/**
 * Logs saved on a rule that must, or must not, make it fire. They are tried at
 * every change of the rule and at every synchronization; an unexpected outcome
 * is shown and never blocks anything. Every query carries the organization id.
 */

import { sql } from 'kysely';
import { cleanJson, inspectJson } from '@logtide/reservoir';
import {
  MAX_RULE_SAMPLES,
  type SigmaRuleSample,
  type SigmaRuleSampleCounts,
  type SigmaSampleLog,
} from '@logtide/shared';
import { db } from '../../database/connection.js';
import { reservoir } from '../../database/reservoir.js';
import { piiMaskingService } from '../pii-masking/service.js';
import { projectsService } from '../projects/service.js';
import { RegexBusyError } from '../../utils/regex/match-run.js';
import { loadEntityContext } from '../siem/grouping/context.js';
import { createLogReader } from '../siem/grouping/reader.js';
import { SigmaDetectionEngine, type LogEntry } from './detection-engine.js';
import { exceptionInput, matchesException, type ActiveException } from './exceptions.js';
import { sigmaExceptionsService } from './exceptions-service.js';
import { loadLogsourceResolver } from './logsource/mapping-service.js';
import { mappedLog } from './logsource/resolver.js';
import { loadPreviewTarget } from './preview-service.js';
import { Refused } from './refused.js';
import { tryRule } from './rule-trials.js';
import type { ParsedSigmaRule } from './types.js';

/** Trying the samples of a rule stops after this long. */
export const SAMPLES_DEADLINE_MS = 10_000;
const NOT_TRIED = 'Not tried: the samples before it took too long';
/** A sample larger than this is refused. */
export const MAX_SAMPLE_BYTES = 64 * 1024;
/** Masking rules of the organization, without those of one project. */
const NO_PROJECT = '00000000-0000-0000-0000-000000000000';

export class RuleSampleError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 | 409 = 400) {
    super(message);
    this.name = 'RuleSampleError';
  }
}

/** A pasted log: plain text, or JSON with or without the shape LogTide uses. */
export function parseSampleLog(input: string | Record<string, unknown>): SigmaSampleLog {
  let value: unknown = input;
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > MAX_SAMPLE_BYTES) throw new RuleSampleError('The log is larger than 64 KiB');
    try {
      value = JSON.parse(input);
    } catch {
      value = input;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) value = { message: input };
  }
  if (inspectJson(value) === 'too_deep') throw new RuleSampleError('The log is nested too deeply');
  const { message, msg, service, level, time, metadata, ...rest } = value as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
  const known = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  // Fields outside the usual shape are what ingestion would put in the metadata.
  const fields = { ...rest, ...(metadata === known ? {} : metadata === undefined ? {} : { metadata }), ...known };
  const log = cleanJson<SigmaSampleLog>({
    message: text(message) ?? text(msg) ?? '',
    ...(text(service) ? { service: text(service) } : {}),
    ...(text(level) ? { level: text(level) } : {}),
    ...(text(time) ? { time: text(time) } : {}),
    ...(Object.keys(fields).length > 0 ? { metadata: fields } : {}),
  });
  if (!log.message && !log.metadata) throw new RuleSampleError('The log is empty');
  if (Buffer.byteLength(JSON.stringify(log)) > MAX_SAMPLE_BYTES) {
    throw new RuleSampleError('The log is larger than 64 KiB');
  }
  return log;
}

/** Masked like the logs that come in. Throws rather than keep it as it was. */
export async function maskSampleLog(
  log: SigmaSampleLog,
  organizationId: string,
  projectId: string | null
): Promise<SigmaSampleLog> {
  const copy = structuredClone(log);
  const project = projectId ?? NO_PROJECT;
  const rules = await piiMaskingService.getRuleSet(organizationId, project);
  const run = piiMaskingService.startRun(organizationId, { forReader: true });
  const failed = await piiMaskingService.maskLogBatch([copy as any], organizationId, project, rules, run).catch((err: unknown) => {
    if (err instanceof RegexBusyError) throw new RuleSampleError(err.message);
    throw err;
  });
  if (failed.length > 0) throw new RuleSampleError('The log could not be masked, so it was not saved');
  return copy;
}

export interface SampleInput {
  log: SigmaSampleLog;
  projectId: string | null;
}

export interface SampleOutcome {
  /** The rule would record a detection; null when it could not be evaluated. */
  matched: boolean | null;
  error: string | null;
  matchedFields: Record<string, unknown> | null;
  /** Matched, but an exception of the rule keeps it out. */
  excepted: boolean;
}

/** Runs one rule on some logs, with the mappings and proxies of the project of each. Only in the thread that tries rules. */
export async function evaluateSamples(
  organizationId: string,
  rule: ParsedSigmaRule,
  samples: SampleInput[],
  exceptions: ActiveException[] = []
): Promise<SampleOutcome[]> {
  const perProject = new Map<string | null, Promise<{ resolver: any; read: ReturnType<typeof createLogReader> }>>();
  const contextOf = (projectId: string | null) => {
    let known = perProject.get(projectId);
    if (!known) {
      known = Promise.all([
        loadLogsourceResolver(organizationId, projectId ?? undefined),
        loadEntityContext(organizationId, projectId),
      ]).then(([resolver, context]) => ({ resolver, read: createLogReader(context, resolver) }));
      perProject.set(projectId, known);
    }
    return known;
  };

  const outcomes: SampleOutcome[] = [];
  const deadline = performance.now() + SAMPLES_DEADLINE_MS;
  for (const { log, projectId } of samples) {
    // Other requests get their turn between one sample and the next.
    await new Promise((resolve) => setImmediate(resolve));
    if (performance.now() >= deadline) {
      outcomes.push({ matched: null, error: NOT_TRIED, matchedFields: null, excepted: false });
      continue;
    }
    const { resolver, read } = await contextOf(projectId);
    const entry = log as LogEntry;
    let error: string | null = null;
    const match = SigmaDetectionEngine.matchRule(
      rule,
      entry,
      undefined,
      (_id, message) => (error ??= message),
      resolver ? mappedLog(resolver, entry) : undefined
    );
    let excepted = false;
    if (match && exceptions.length > 0) {
      const { fields, scope } = exceptionInput(read(entry, match.quiet ?? false), match);
      excepted = exceptions.some((e) => matchesException(fields, e, scope));
    }
    outcomes.push({
      matched: match ? !excepted : error ? null : false,
      error,
      matchedFields: match?.matchedFields ?? null,
      excepted,
    });
  }
  return outcomes;
}

type SampleRow = {
  id: string;
  sigma_rule_id: string;
  project_id: string | null;
  name: string | null;
  log: Record<string, unknown>;
  should_match: boolean;
  last_matched: boolean | null;
  last_error: string | null;
  last_checked_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
};

function toSample(row: SampleRow): SigmaRuleSample {
  return {
    id: row.id,
    ruleId: row.sigma_rule_id,
    projectId: row.project_id,
    name: row.name,
    log: row.log as unknown as SigmaSampleLog,
    shouldMatch: row.should_match,
    lastMatched: row.last_matched,
    lastError: row.last_error,
    lastCheckedAt: row.last_checked_at ? new Date(row.last_checked_at).toISOString() : null,
    passed: row.last_checked_at ? row.last_matched === row.should_match : null,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function listSamples(ruleId: string, organizationId: string): Promise<SigmaRuleSample[]> {
  const rows = await db
    .selectFrom('sigma_rule_samples')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('sigma_rule_id', '=', ruleId)
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.map((r) => toSample(r as unknown as SampleRow));
}

export async function sampleCounts(ruleId: string, organizationId: string): Promise<SigmaRuleSampleCounts> {
  const row = await db
    .selectFrom('sigma_rule_samples')
    .select([
      sql<number>`count(*)::int`.as('total'),
      sql<number>`(count(*) FILTER (WHERE last_checked_at IS NOT NULL
        AND last_matched IS DISTINCT FROM should_match))::int`.as('failing'),
    ])
    .where('organization_id', '=', organizationId)
    .where('sigma_rule_id', '=', ruleId)
    .executeTakeFirst();
  return { total: row?.total ?? 0, failing: row?.failing ?? 0 };
}

/** Shared by the rules of one synchronization: once there is no turn, it does not wait for one again. */
export interface SampleRun {
  full: boolean;
}

/**
 * Tries every sample on the rule as it is now and keeps the outcomes. After a
 * change of the rule it never fails: samples there was no turn for are left as
 * not tried, and tryLeftSamples gets to them. `asked`: trying them is the
 * request itself, which can be refused.
 */
export async function trySamples(
  ruleId: string,
  organizationId: string,
  { asked = false, run }: { asked?: boolean; run?: SampleRun } = {}
): Promise<SigmaRuleSampleCounts> {
  const { total } = await sampleCounts(ruleId, organizationId);
  if (total === 0) return { total: 0, failing: 0 };
  const write = (columns: { last_matched: null; last_error: string | null; last_checked_at: Date | null }) =>
    db
      .updateTable('sigma_rule_samples')
      .set(columns)
      .where('organization_id', '=', organizationId)
      .where('sigma_rule_id', '=', ruleId)
      .execute();
  if (!run?.full) {
    try {
      return await tryRule(organizationId, 'storedSamples', { organizationId, ruleId });
    } catch (error) {
      if (asked) throw error;
      if (error instanceof Refused && error.status === 429) {
        if (run) run.full = true;
      } else {
        console.error(`[Sigma] The samples of rule ${ruleId} were not tried:`, error);
        if (error instanceof Refused) {
          // The thread gave up on them, and would again: that is the outcome.
          await write({ last_matched: null, last_error: error.message, last_checked_at: new Date() });
          return { total, failing: total };
        }
      }
    }
  }
  // What they said was about the rule as it was before.
  await write({ last_matched: null, last_error: null, last_checked_at: null });
  return { total, failing: 0 };
}

/**
 * Tries the samples left behind, a rule of each organization at a time. One
 * without a turn is left for the next call.
 */
export async function tryLeftSamples(limitMs = 20_000): Promise<void> {
  // One just added is being tried by its own request.
  const { rows } = await sql<{ organization_id: string; sigma_rule_id: string }>`
    SELECT organization_id, sigma_rule_id
    FROM (
      SELECT organization_id, sigma_rule_id, row_number() OVER (PARTITION BY organization_id ORDER BY random()) AS place
      FROM sigma_rule_samples
      WHERE last_checked_at IS NULL AND created_at < now() - interval '1 minute'
      GROUP BY organization_id, sigma_rule_id
    ) waiting
    ORDER BY place, random()
    LIMIT 200`.execute(db);
  const runs = new Map<string, SampleRun>();
  const deadline = Date.now() + limitMs;
  for (const { organization_id: organizationId, sigma_rule_id: ruleId } of rows) {
    if (Date.now() >= deadline) return;
    const run = runs.get(organizationId) ?? { full: false };
    runs.set(organizationId, run);
    if (!run.full) await trySamples(ruleId, organizationId, { run });
  }
}

/** The same, here: only in the thread that tries rules. */
export async function tryStoredSamples(ruleId: string, organizationId: string): Promise<SigmaRuleSampleCounts> {
  const samples = await listSamples(ruleId, organizationId);
  if (samples.length === 0) return { total: 0, failing: 0 };
  const target = await loadPreviewTarget(ruleId, organizationId);
  if (!target) return { total: 0, failing: 0 };
  const exceptions = await sigmaExceptionsService.loadActiveForRules(organizationId, [ruleId], new Date());
  const outcomes = await evaluateSamples(organizationId, target.rule, samples, exceptions.get(ruleId) ?? []);
  for (const [i, sample] of samples.entries()) {
    await db
      .updateTable('sigma_rule_samples')
      .set({
        last_matched: outcomes[i].matched,
        last_error: outcomes[i].error?.slice(0, 500) ?? null,
        last_checked_at: new Date(),
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', sample.id)
      .execute();
  }
  return {
    total: samples.length,
    failing: samples.filter((s, i) => outcomes[i].matched !== s.shouldMatch).length,
  };
}

export interface NewSample {
  ruleId: string;
  organizationId: string;
  userId: string;
  name?: string | null;
  shouldMatch: boolean;
  /** A pasted log, masked before it is saved... */
  log?: string | Record<string, unknown>;
  /** ...or one LogTide already has, as it was stored. */
  logId?: string;
  projectId?: string | null;
}

export async function addSample(input: NewSample): Promise<SigmaRuleSample> {
  const { ruleId, organizationId } = input;
  const target = await loadPreviewTarget(ruleId, organizationId);
  if (!target) throw new RuleSampleError('Sigma rule not found', 404);
  // Only projects of the organization count.
  const wanted = input.projectId ?? target.projectId;
  const projectId = wanted && (await projectsService.projectBelongsToOrg(wanted, organizationId)) ? wanted : null;

  let log: SigmaSampleLog;
  if (input.logId) {
    if (!projectId) throw new RuleSampleError('projectId is needed to read a log');
    const record = await reservoir.getById({ id: input.logId, projectId });
    if (!record) throw new RuleSampleError('Log not found', 404);
    log = parseSampleLog({
      message: record.message,
      service: record.service,
      level: record.level,
      time: new Date(record.time).toISOString(),
      metadata: (record.metadata as Record<string, unknown> | undefined) ?? {},
    });
  } else if (input.log !== undefined) {
    log = await maskSampleLog(parseSampleLog(input.log), organizationId, projectId);
  } else {
    throw new RuleSampleError('Send a log or the id of one');
  }

  const id = await db.transaction().execute(async (trx) => {
    // The row of the rule keeps two requests from passing the limit together.
    const rule = await trx
      .selectFrom('sigma_rules')
      .select('id')
      .where('id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .forUpdate()
      .executeTakeFirst();
    if (!rule) throw new RuleSampleError('Sigma rule not found', 404);
    const { n } = await trx
      .selectFrom('sigma_rule_samples')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('organization_id', '=', organizationId)
      .where('sigma_rule_id', '=', ruleId)
      .executeTakeFirstOrThrow();
    if (n >= MAX_RULE_SAMPLES) {
      throw new RuleSampleError(`A rule can keep ${MAX_RULE_SAMPLES} sample logs. Delete one first.`, 409);
    }
    const row = await trx
      .insertInto('sigma_rule_samples')
      .values({
        organization_id: organizationId,
        sigma_rule_id: ruleId,
        project_id: projectId,
        name: input.name?.trim() || null,
        log: JSON.stringify(log),
        should_match: input.shouldMatch,
        created_by: input.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  await trySamples(ruleId, organizationId);
  const saved = (await listSamples(ruleId, organizationId)).find((s) => s.id === id);
  if (!saved) throw new RuleSampleError('Sample not found', 404);
  return saved;
}

export async function updateSample(
  id: string,
  ruleId: string,
  organizationId: string,
  patch: { name?: string | null; shouldMatch?: boolean }
): Promise<SigmaRuleSample | null> {
  const row = await db
    .updateTable('sigma_rule_samples')
    .set({
      // Always something to write, also for an empty patch.
      organization_id: organizationId,
      ...(patch.name !== undefined ? { name: patch.name?.trim() || null } : {}),
      ...(patch.shouldMatch !== undefined ? { should_match: patch.shouldMatch } : {}),
    })
    .where('id', '=', id)
    .where('sigma_rule_id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .returningAll()
    .executeTakeFirst();
  return row ? toSample(row as unknown as SampleRow) : null;
}

export async function deleteSample(id: string, ruleId: string, organizationId: string): Promise<boolean> {
  const result = await db
    .deleteFrom('sigma_rule_samples')
    .where('id', '=', id)
    .where('sigma_rule_id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}
