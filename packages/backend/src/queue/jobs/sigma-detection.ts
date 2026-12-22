import { SigmaDetectionEngine, type LogEntry, type RuleErrorSummary } from '../../modules/sigma/detection-engine.js';
import { db } from '../../database/connection.js';
import { createQueue } from '../connection.js';
import { sql } from 'kysely';
import { authorOf } from '../../modules/sigma/rule-authors.js';
import { sigmaExceptionsService } from '../../modules/sigma/exceptions-service.js';
import { partitionMatches } from '../../modules/sigma/exceptions.js';
import { notificationChannelsService } from '../../modules/notification-channels/service.js';
import { resolveChannelsForEvent } from '../../modules/notification-channels/resolver.js';
import { loadLogReader } from '../../modules/siem/grouping/reader.js';
import { recordDetections } from '../../modules/siem/grouping/record.js';
import { groupDetections } from '../../modules/siem/grouping/group.js';
import { afterGrouping } from '../../modules/siem/grouping/after.js';
import { toldByIncident } from '../../modules/siem/grouping/notify.js';
import { claimRuleNotice, inNewCriticalIncident, releaseRuleNotice } from '../../modules/siem/grouping/rule-notice.js';

/** Wait before the job runs again when the detections cannot be stored: 1 minute, then up to 30. */
const RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 30 * 60_000;
/** About a day of database trouble. */
const MAX_RETRIES = 50;

export interface SigmaDetectionData {
  logs: LogEntry[];
  organizationId: string;
  projectId?: string;
  /** Set when the job queues itself again: the first job, and how many times since. */
  retry?: { jobId: string; queuedAt: string; count: number };
}

export interface SigmaDetectionMatch {
  logIndex: number;
  sigmaRuleId: string;
  ruleTitle: string;
  ruleLevel: string;
  matchedAt: Date;
  mitreTactics?: string[];
  mitreTechniques?: string[];
  matchedFields?: Record<string, any>;
  /** Recorded, but opens nothing and notifies nobody: see MatchedRule. */
  quiet?: boolean;
  test?: boolean;
  aliased?: Record<string, any>;
}

/** A rule that fails is counted on the rule, where its owner can see it. */
async function recordRuleErrors(organizationId: string, errors: Map<string, RuleErrorSummary>): Promise<void> {
  for (const [ruleId, { count, message }] of errors) {
    console.warn('[SigmaDetection] Rule %s could not be evaluated %d time(s): %s', ruleId, count, message);
    try {
      await db
        .updateTable('sigma_rules')
        .set({
          eval_error_count: sql<number>`eval_error_count + ${count}`,
          eval_error_message: message.slice(0, 500),
          eval_error_at: sql<Date>`now()`,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', ruleId)
        .execute();
    } catch (error) {
      console.error('[SigmaDetection] Error recording rule errors:', error);
    }
  }
}

async function recordExceptionHits(organizationId: string, hits: Map<string, number>): Promise<void> {
  if (hits.size === 0) return;
  const total = [...hits.values()].reduce((a, b) => a + b, 0);
  console.log(`[SigmaDetection] ${total} matches suppressed by rule exceptions`);
  try {
    await sigmaExceptionsService.recordHits(organizationId, hits, new Date());
  } catch (error) {
    console.error('[SigmaDetection] Error recording exception hits:', error);
  }
}

/** Identity of the work across the runs of the job, so that no detection is stored twice. */
function originOf(job: any): { id: string; queuedAt: Date } | undefined {
  const retry = (job.data as SigmaDetectionData).retry;
  if (retry) return { id: retry.jobId, queuedAt: new Date(retry.queuedAt) };
  return job.id && job.timestamp ? { id: String(job.id), queuedAt: new Date(job.timestamp) } : undefined;
}

/**
 * The queue retries at once, which does not outlast a database restart. A
 * later run stores what is missing. Throws when even that cannot be queued.
 */
async function runAgainLater(job: any, cause: unknown): Promise<void> {
  const data = job.data as SigmaDetectionData;
  const origin = originOf(job);
  const count = (data.retry?.count ?? 0) + 1;
  // The project or the organization is gone: nothing left to protect.
  const orphan = (cause as { code?: string } | null)?.code === '23503';
  if (!origin || orphan || count > MAX_RETRIES) throw cause;
  await createQueue('sigma-detection').add(
    'detect-logs',
    { ...data, retry: { jobId: origin.id, queuedAt: origin.queuedAt.toISOString(), count } },
    { delay: Math.min(RETRY_AFTER_MS * count, MAX_RETRY_AFTER_MS) }
  );
  console.warn(`[SigmaDetection] Detections not stored, retry ${count} queued`);
}

/**
 * Process Sigma detection job
 * Evaluates a batch of logs against active Sigma rules
 */
export async function processSigmaDetection(job: any) {
  const data: SigmaDetectionData = job.data;

  console.log(
    `[SigmaDetection] Processing ${data.logs.length} logs for org ${data.organizationId}`
  );

  try {
    // Evaluate logs against Sigma rules
    const ruleErrors = new Map<string, RuleErrorSummary>();
    const results = await SigmaDetectionEngine.evaluateBatch(
      data.logs,
      data.organizationId,
      data.projectId,
      ruleErrors
    );
    // Counters wait until nothing can make the job run again, or a retry
    // would count the same errors and exception hits twice.
    let suppressedHits = new Map<string, number>();
    const count = async () => {
      await recordRuleErrors(data.organizationId, ruleErrors);
      await recordExceptionHits(data.organizationId, suppressedHits);
    };

    // Collect all matches
    let allMatches: SigmaDetectionMatch[] = [];

    results.forEach((result, logIndex) => {
      if (result.matched) {
        result.matchedRules.forEach((matchedRule) => {
          // Extract MITRE tactics and techniques from tags
          const mitreTactics = matchedRule.ruleTags
            ?.filter(t => t.startsWith('attack.') && !t.match(/\bt\d{4}/i))
            .map(t => t.replace('attack.', '')) || [];
          const mitreTechniques = matchedRule.ruleTags
            ?.filter(t => t.match(/attack\.t\d{4}/i))
            .map(t => t.replace('attack.', '').toUpperCase()) || [];

          allMatches.push({
            logIndex,
            sigmaRuleId: matchedRule.sigmaRuleId,
            ruleTitle: matchedRule.ruleTitle,
            ruleLevel: matchedRule.ruleLevel,
            matchedAt: matchedRule.matchedAt,
            mitreTactics,
            mitreTechniques,
            matchedFields: matchedRule.matchedFields,
            quiet: matchedRule.quiet,
            test: matchedRule.test,
            aliased: matchedRule.aliased,
          });
        });
      }
    });

    // The log as each match saw it, for exceptions and grouping alike.
    const read = allMatches.length > 0 ? await loadLogReader(data.organizationId, data.projectId ?? null) : null;
    const readingOf = (match: { logIndex: number; quiet?: boolean }) =>
      read!(data.logs[match.logIndex], match.quiet ?? false);

    // Apply per-rule exceptions BEFORE any detection event, incident input or
    // notification exists. Fails toward alerting: if the exceptions cannot be
    // loaded, every match is kept.
    if (allMatches.length > 0) {
      const now = new Date();
      try {
        const ruleIds = [...new Set(allMatches.map((m) => m.sigmaRuleId))];
        const active = await sigmaExceptionsService.loadActiveForRules(
          data.organizationId,
          ruleIds,
          now
        );
        if (active.size > 0) {
          const { kept, suppressed } = partitionMatches(allMatches, data.logs, active, now, readingOf);
          allMatches = kept;
          suppressedHits = suppressed;
        }
      } catch (error) {
        console.error('[SigmaDetection] Error applying rule exceptions, keeping all matches:', error);
      }
    }

    if (allMatches.length === 0) {
      await count();
      // No detections — log only when DEBUG_SIGMA is enabled to avoid noisy worker output
      if (process.env.DEBUG_SIGMA === 'true') {
        console.log(
          `[SigmaDetection] No matches for ${data.logs.length} logs (org ${data.organizationId})`
        );
      }
      return;
    }

    console.log(
      `[SigmaDetection] Found ${allMatches.length} matches across ${data.logs.length} logs`
    );

    // Store the detections, all of them or none.
    const recorded = await recordDetections({
      organizationId: data.organizationId,
      projectId: data.projectId ?? null,
      logs: data.logs,
      matches: allMatches,
      entities: readingOf,
      job: originOf(job),
    });
    await count();
    console.log(`[SigmaDetection] Created ${recorded.ids.filter(Boolean).length} detection_event records`);

    // Group them. Whatever fails here stays pending for the recovery job.
    const detectionIds = recorded.ids.filter((id): id is string => id !== null);
    const silenced = new Set<string>();
    let told = new Set<string>();
    let urgent = new Set<string>();
    try {
      const outcome = await groupDetections(detectionIds, data.organizationId);
      for (const id of outcome.muted) silenced.add(id);
      await afterGrouping(data.organizationId, outcome);
      told = await toldByIncident(data.organizationId, detectionIds);
      urgent = await inNewCriticalIncident(data.organizationId, detectionIds, outcome.opened);
    } catch (error) {
      console.error('[SigmaDetection] Error grouping detections, left for the recovery job:', error);
    }

    // Remember when each rule last produced a kept match (metadata table only).
    // What a rule finds in test has no id here: it is not a firing.
    try {
      const firedRuleIds = [...new Set(allMatches.filter((_, i) => recorded.ids[i]).map((m) => m.sigmaRuleId))];
      if (firedRuleIds.length > 0) {
        await db
          .updateTable('sigma_rules')
          .set({ last_fired_at: sql<Date>`now()` })
          .where('organization_id', '=', data.organizationId)
          .where('id', 'in', firedRuleIds)
          .execute();
      }
    } catch (error) {
      console.error('[SigmaDetection] Error updating last_fired_at:', error);
    }

    // Group matches by Sigma rule
    const matchesByRule = new Map<string, SigmaDetectionMatch[]>();

    const toldMatches = new Set<SigmaDetectionMatch>();
    // For the TLP label: the incident of each notice is read when it is sent.
    const detectionOf = new Map<SigmaDetectionMatch, string>();
    allMatches.forEach((match, i) => {
      const id = recorded.ids[i];
      if (id) detectionOf.set(match, id);
      if (recorded.silent[i] || (id && silenced.has(id))) return;
      if (id && told.has(id)) toldMatches.add(match);
      const existing = matchesByRule.get(match.sigmaRuleId) || [];
      existing.push(match);
      matchesByRule.set(match.sigmaRuleId, existing);
    });

    // Save detection history and trigger notifications
    for (const [sigmaRuleId, matches] of matchesByRule.entries()) {
      const firstMatch = matches[0];

      try {
        // Find the Sigma rule in database
        const sigmaRule = await db
          .selectFrom('sigma_rules')
          .leftJoin('sigma_rule_overrides', 'sigma_rule_overrides.sigma_rule_id', 'sigma_rules.id')
          .select([
            'sigma_rules.id',
            'sigma_rules.title',
            'sigma_rules.level',
            'sigma_rules.author',
            'sigma_rules.raw_yaml',
            'sigma_rules.webhook_url',
            // Recipients tuned on a synced rule replace the rule's.
            sql<string[]>`COALESCE(sigma_rule_overrides.email_recipients, sigma_rules.email_recipients)`.as('email_recipients'),
          ])
          .where('sigma_rules.id', '=', sigmaRuleId)
          .where('sigma_rules.organization_id', '=', data.organizationId)
          .executeTakeFirst();

        if (!sigmaRule) {
          console.warn(`[SigmaDetection] Sigma rule not found: ${sigmaRuleId}`);
          continue;
        }

        // Log detection for monitoring
        console.log(
          `[SigmaDetection] Sigma rule matched: ${firstMatch.ruleTitle} (${matches.length} matches, level: ${firstMatch.ruleLevel})`
        );

        // Destinations: the rule's own channels, else the organization
        // defaults for sigma, else the owners and admins fallback (when SMTP
        // is configured), and always the addresses set on the rule itself.
        const ruleChannels = await notificationChannelsService.getSigmaRuleChannels(
          sigmaRule.id,
          data.organizationId
        );
        const routing = await resolveChannelsForEvent({
          organizationId: data.organizationId,
          eventType: 'sigma',
          explicitChannels: ruleChannels,
        });
        const ownRecipients = sigmaRule.email_recipients ?? [];
        const hasOwn = ownRecipients.length > 0 || !!sigmaRule.webhook_url;

        if (routing.source === 'none' && routing.fallback === null && !hasOwn) {
          console.log(
            `[SigmaDetection] Sigma rule "${firstMatch.ruleTitle}" matched but has no notification settings (detection-only mode)`
          );
          continue;
        }

        // Default destinations already heard about these from the incident,
        // the addresses of the rule did not.
        const covered = routing.source !== 'explicit' && matches.every((m) => toldMatches.has(m));
        if (covered && ownRecipients.length === 0) {
          console.log(`[SigmaDetection] "${firstMatch.ruleTitle}" is covered by its incident, no separate notice`);
          continue;
        }

        // Per-rule cooldown: a busy service can match the same rule in most
        // ingest requests, which would mail the owners once per request.
        // Detection events are still recorded for every match.
        // A new critical incident is always told.
        const now = new Date(Date.now());
        const turn = await claimRuleNotice(data.organizationId, sigmaRule.id, now, {
          always: matches.some((m) => urgent.has(detectionOf.get(m) ?? '')),
        });
        if (!turn.granted) {
          console.log(
            `[SigmaDetection] Notification for "${firstMatch.ruleTitle}" held back (cooldown)`
          );
          continue;
        }

        // Queue notification job directly (no alert rule needed). `kind` makes
        // the worker use the 1.6 path (channels, org defaults, fallback);
        // `event_type` tells it which org defaults apply.
        const notificationQueue = createQueue('alert-notifications');
        const author = authorOf(sigmaRule);

        const notice = {
          historyId: null, // No alert history for Sigma rules
          kind: 'triggered',
          event_type: 'sigma',
          rule_id: sigmaRule.id,
          rule_name: `[Sigma] ${firstMatch.ruleTitle}`,
          organization_id: data.organizationId,
          project_id: data.projectId || null,
          log_count: matches.length,
          threshold: 1, // Sigma rules are match-based, not threshold-based
          time_window: 1, // Immediate detection
          email_recipients: ownRecipients,
          ...(covered && { own_recipients_only: true }),
          webhook_url: sigmaRule.webhook_url,
          rule_level: firstMatch.ruleLevel || sigmaRule.level,
          detection_ids: matches.map((m) => detectionOf.get(m)).filter((id): id is string => !!id),
          service: (data.logs[firstMatch.logIndex] as { service?: string } | undefined)?.service || 'unknown',
          ...(author && { rule_author: author }),
          ...(turn.held > 0 && { held_notices: turn.held }),
        };
        try {
          await notificationQueue.add('send-notification', notice);
        } catch (error) {
          await releaseRuleNotice(data.organizationId, sigmaRule.id, now, turn);
          throw error;
        }

        console.log(
          `[SigmaDetection] Queued notification for: ${firstMatch.ruleTitle}`
        );
      } catch (error) {
        console.error(
          `[SigmaDetection] Error saving detection for rule ${sigmaRuleId}:`,
          error
        );
      }
    }

    console.log(`[SigmaDetection] Job completed successfully`);
  } catch (error) {
    // Everything after the detections are stored has its own handling.
    console.error(`[SigmaDetection] Job failed:`, error);
    await runAgainLater(job, error);
  }
}
