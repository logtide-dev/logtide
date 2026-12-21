/**
 * Exception Parsing Job
 *
 * BullMQ job that parses stack traces from error/critical logs.
 * Triggered asynchronously after log ingestion.
 * Also queues error notifications for organization members.
 */

import { sql } from 'kysely';
import { db } from '../../database/connection.js';
import { ExceptionDetectionService } from '../../modules/exceptions/detection.js';
import { FingerprintService } from '../../modules/exceptions/fingerprint-service.js';
import { ExceptionService } from '../../modules/exceptions/service.js';
import { SourceMapUnminifier } from '../../modules/sourcemaps/unminify.js';
import { sourceMapsService } from '../../modules/sourcemaps/index.js';
import { errorNotificationQueue, type ErrorNotificationJobData } from './error-notification.js';
import type { IJob } from '../abstractions/types.js';

export interface ExceptionParsingJobData {
  logs: Array<{
    id: string;
    message: string;
    level: 'error' | 'critical';
    service: string;
    metadata?: Record<string, unknown>;
  }>;
  organizationId: string;
  projectId: string;
}

const exceptionService = new ExceptionService(db);
const unminifier = new SourceMapUnminifier(sourceMapsService);

/**
 * Count one occurrence against an ignored group. Returns true when the group
 * was reopened by this occurrence (ignore date passed or event budget reached).
 */
async function countIgnoredOccurrence(groupId: string, organizationId: string): Promise<boolean> {
  // In a single UPDATE every right-hand side reads the pre-update row, so the
  // expiry condition is evaluated once per row version.
  const result = await sql<{ status: string }>`
    UPDATE error_groups SET
      status = CASE WHEN (ignored_until IS NOT NULL AND ignored_until <= now()) OR (ignore_until_count IS NOT NULL AND ignored_event_count + 1 >= ignore_until_count) THEN 'open' ELSE status END,
      ignored_until = CASE WHEN (ignored_until IS NOT NULL AND ignored_until <= now()) OR (ignore_until_count IS NOT NULL AND ignored_event_count + 1 >= ignore_until_count) THEN NULL ELSE ignored_until END,
      ignore_until_count = CASE WHEN (ignored_until IS NOT NULL AND ignored_until <= now()) OR (ignore_until_count IS NOT NULL AND ignored_event_count + 1 >= ignore_until_count) THEN NULL ELSE ignore_until_count END,
      ignored_event_count = CASE WHEN (ignored_until IS NOT NULL AND ignored_until <= now()) OR (ignore_until_count IS NOT NULL AND ignored_event_count + 1 >= ignore_until_count) THEN 0 ELSE ignored_event_count + 1 END,
      updated_at = now()
    WHERE id = ${groupId}::uuid
      AND organization_id = ${organizationId}::uuid
      AND status = 'ignored'
    RETURNING status
  `.execute(db);
  return result.rows[0]?.status === 'open';
}

/**
 * Process exception parsing job
 * Parses stack traces from error/critical logs and stores in database
 */
export async function processExceptionParsing(job: IJob<ExceptionParsingJobData>): Promise<void> {
  const { logs, organizationId, projectId } = job.data;

  console.log(`[ExceptionParsing] Processing ${logs.length} error/critical logs`);

  const stats = {
    parsed: 0,
    skipped: 0,
    errors: 0,
    alreadyExists: 0,
  };

  for (const log of logs) {
    try {
      const alreadyExists = await exceptionService.exceptionExists(log.id);
      if (alreadyExists) {
        stats.alreadyExists++;
        continue;
      }

      // Use detection service: tries structured metadata.exception first, then text parsing
      const parsed = ExceptionDetectionService.detectException(log.message, log.metadata);
      if (!parsed) {
        stats.skipped++;
        continue;
      }

      // Source map un-minification: resolve original locations if maps are available
      const release = log.metadata?.release as string | undefined;
      if (release && parsed.frames.length > 0) {
        try {
          await unminifier.unminifyFrames(parsed.frames, projectId, release);
        } catch (err) {
          console.warn(`[ExceptionParsing] Source map unminification failed for ${log.id}:`, err);
        }
      }

      const fingerprint = FingerprintService.generate(parsed);
      const topFrame = FingerprintService.topAppFrame(parsed);

      // Check if this is a new error group (first occurrence with this fingerprint)
      let existingGroup = await db
        .selectFrom('error_groups')
        .select(['id', 'occurrence_count', 'status'])
        .where('fingerprint', '=', fingerprint)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();

      // Groups created before frame normalization carry the old fingerprint and
      // merge key (raw minified path, build hashes). Look those up too, in this
      // project only, so new events of an existing error keep landing in it.
      const legacyFingerprint = FingerprintService.generateLegacy(parsed);
      const legacyTopFrame = FingerprintService.legacyTopAppFrame(parsed);
      let effectiveFingerprint = fingerprint;

      if (!existingGroup && legacyFingerprint !== fingerprint) {
        const legacyMatch = await db
          .selectFrom('error_groups')
          .select(['id', 'fingerprint', 'occurrence_count', 'status'])
          .where('organization_id', '=', organizationId)
          .where('project_id', '=', projectId)
          .where('fingerprint', '=', legacyFingerprint)
          .executeTakeFirst();
        if (legacyMatch) {
          effectiveFingerprint = legacyMatch.fingerprint;
          existingGroup = {
            id: legacyMatch.id,
            occurrence_count: legacyMatch.occurrence_count,
            status: legacyMatch.status,
          };
        }
      }

      // No exact fingerprint match: auto-merge into an existing group that shares
      // the coarse key (same type + normalized message + top app frame), so a
      // stack that differs only in its deep frames does not spawn a duplicate
      // group. The key is computed by the same Postgres function on both sides.
      // The legacy top frame is tried second for groups keyed before normalization.
      if (!existingGroup && topFrame) {
        const frames = legacyTopFrame && legacyTopFrame !== topFrame ? [topFrame, legacyTopFrame] : [topFrame];
        for (const frame of frames) {
          const mergeMatch = await db
            .selectFrom('error_groups')
            .select(['id', 'fingerprint', 'occurrence_count', 'status'])
            .where('organization_id', '=', organizationId)
            .where('project_id', '=', projectId)
            .where(
              'merge_key',
              '=',
              sql<string>`logtide_merge_key(${parsed.exceptionType}, ${parsed.exceptionMessage}, ${frame})`
            )
            .orderBy('first_seen', 'asc')
            .executeTakeFirst();

          if (mergeMatch) {
            effectiveFingerprint = mergeMatch.fingerprint;
            existingGroup = {
              id: mergeMatch.id,
              occurrence_count: mergeMatch.occurrence_count,
              status: mergeMatch.status,
            };
            break;
          }
        }
      }

      const isNewErrorGroup = !existingGroup;

      const exceptionId = await exceptionService.createException({
        organizationId,
        projectId,
        logId: log.id,
        parsedData: parsed,
        fingerprint: effectiveFingerprint,
        service: log.service,
        topFrame,
      });

      // A previously resolved error that recurs is a regression: reopen it so
      // it is visible and not folded into a "resolved" bucket. The conditional
      // UPDATE is atomic, so only one of several concurrent jobs sees the
      // transition.
      let isRegression = false;
      let isEscalating = false;
      if (existingGroup?.status === 'resolved') {
        const reopened = await db
          .updateTable('error_groups')
          .set({
            status: 'open',
            resolved_at: null,
            resolved_by: null,
            regressed_at: sql<Date>`now()`,
            updated_at: sql<Date>`now()`,
          })
          .where('id', '=', existingGroup.id)
          .where('organization_id', '=', organizationId)
          .where('status', '=', 'resolved')
          .returning('id')
          .executeTakeFirst();
        isRegression = !!reopened;
      } else if (existingGroup?.status === 'ignored') {
        // Count the occurrence against the ignore limits; the group reopens
        // (escalates) when the date passed or the event budget is used up. One
        // statement, so concurrent jobs serialise on the row lock and exactly
        // one sees the transition.
        isEscalating = await countIgnoredOccurrence(existingGroup.id, organizationId);
      }

      stats.parsed++;

      console.log(
        `[ExceptionParsing] Parsed ${parsed.exceptionType} from ${log.service} ` +
        `(${parsed.frames.length} frames, fingerprint: ${fingerprint.substring(0, 8)}...)`
      );

      // Queue error notification (will be filtered by status in the notification job)
      try {
        const notificationData: ErrorNotificationJobData = {
          exceptionId,
          organizationId,
          projectId,
          fingerprint: effectiveFingerprint,
          exceptionType: parsed.exceptionType,
          exceptionMessage: parsed.exceptionMessage,
          language: parsed.language,
          service: log.service,
          isNewErrorGroup,
          isRegression,
          isEscalating,
        };

        await errorNotificationQueue.add('error-notification', notificationData, {
          // Delay by 2 seconds to ensure error group is fully created
          delay: 2000,
        });

        console.log(
          `[ExceptionParsing] Queued notification for ${isNewErrorGroup ? 'new' : 'existing'} error: ${parsed.exceptionType}`
        );
      } catch (notifyError) {
        // Don't fail the whole job if notification queueing fails
        console.error(`[ExceptionParsing] Failed to queue notification:`, notifyError);
      }
    } catch (error) {
      stats.errors++;
      console.error(`[ExceptionParsing] Error parsing log ${log.id}:`, error);
    }
  }

  console.log(
    `[ExceptionParsing] Completed: ` +
    `${stats.parsed} parsed, ${stats.skipped} skipped, ` +
    `${stats.alreadyExists} already exists, ${stats.errors} errors`
  );
}
