import type { QueryParams, QueryResult, StoredLogRecord } from '@logtide/reservoir';
import type { PreviewRange, SigmaPreviewSample, SigmaRulePreviewResult } from '@logtide/shared';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { SigmaDetectionEngine } from './detection-engine.js';
import { exceptionInput, isExceptionActive, matchesException, type ActiveException } from './exceptions.js';
import type { ParsedSigmaRule } from './types.js';
import { ignoresCount, isStale, planRuleUpgrade, withoutCount } from './rule-upgrade.js';
import { mappedLog, matchesLogsource, type LogsourceResolver } from './logsource/resolver.js';
import { loadLogsourceResolver } from './logsource/mapping-service.js';
import { loadEntityContext } from '../siem/grouping/context.js';
import { EMPTY_ENTITY_CONTEXT, type EntityContext } from '../siem/grouping/entity.js';
import { createLogReader, type LogReader } from '../siem/grouping/reader.js';

export const PREVIEW_MAX_LOGS = 50_000;
/** A month needs a longer look; the time limit stays the same. */
export const PREVIEW_MAX_LOGS_30D = 150_000;
export const PREVIEW_PAGE_SIZE = 1_000;
export const PREVIEW_TIMEOUT_MS = 30_000;
export const PREVIEW_MAX_SAMPLES = 20;
/** Slow evaluation hands the event loop back this often. */
const PREVIEW_YIELD_AFTER_MS = 50;
/** The deadline is also checked every this many scanned records. */
export const PREVIEW_DEADLINE_CHECK_EVERY = 100;
const SAMPLE_MESSAGE_MAX = 500;

/**
 * The scan leaves room for ingestion and searches: it gives the event loop back
 * every PREVIEW_DEADLINE_CHECK_EVERY logs, and after a page it waits as long as
 * the page took to read, so it uses at most half of one database connection.
 */
const PREVIEW_MAX_PAUSE_MS = 250;
/** Previews running at once in a process, one per organization. */
export const PREVIEW_MAX_RUNNING = 2;
/** How long a request waits for its turn. */
export const PREVIEW_WAIT_MS = 20_000;

const DAY_MS = 24 * 3_600_000;
const RANGE_MS: Record<PreviewRange, number> = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS };
/** More services than these are not told apart before the scan. */
const PREVIEW_MAX_SERVICES = 1_000;

export interface PreviewInput {
  organizationId: string;
  rule: ParsedSigmaRule;
  projectIds: string[];
  range: PreviewRange;
  exceptions: ActiveException[];
  /** Mappings and aliases of each project that has them. */
  resolvers?: Map<string, LogsourceResolver>;
  /** Proxies of each project, for the exceptions that look at an address. */
  contexts?: Map<string, EntityContext>;
}

export interface PreviewDeps {
  query?: (params: QueryParams) => Promise<QueryResult<StoredLogRecord>>;
  now?: () => Date;
  pause?: (ms: number) => Promise<void>;
  services?: (projectIds: string[], from: Date, to: Date) => Promise<string[]>;
}

/**
 * Run one rule against recent history. Reads logs only through
 * `reservoir.query` (cursor paging), so it works on every storage engine.
 * Scans at most PREVIEW_MAX_LOGS logs (more for 30 days), newest first, and
 * stops after PREVIEW_TIMEOUT_MS, reporting a partial scan instead of failing.
 */
export async function previewRule(
  input: PreviewInput,
  deps: PreviewDeps = {}
): Promise<SigmaRulePreviewResult> {
  const now = deps.now ?? (() => new Date());
  const query =
    deps.query ?? ((params: QueryParams) => reservoir.query(params) as Promise<QueryResult<StoredLogRecord>>);

  const started = now();
  const to = started;
  const from = new Date(to.getTime() - RANGE_MS[input.range]);
  const deadline = started.getTime() + PREVIEW_TIMEOUT_MS;
  const maxLogs = input.range === '30d' ? PREVIEW_MAX_LOGS_30D : PREVIEW_MAX_LOGS;
  const pause = deps.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const result: SigmaRulePreviewResult = {
    range: input.range,
    from: from.toISOString(),
    to: to.toISOString(),
    scanned: 0,
    matches: 0,
    suppressed: 0,
    notEvaluated: 0,
    evaluationError: null,
    truncated: false,
    truncatedReason: null,
    scannedFrom: from.toISOString(),
    samples: [],
  };
  if (input.projectIds.length === 0) return result;
  let reached = to;
  const stop = (reason: 'max_logs' | 'timeout'): SigmaRulePreviewResult => {
    result.truncated = true;
    result.truncatedReason = reason;
    result.scannedFrom = reached.toISOString();
    return result;
  };

  const services = await servicesToScan(input, from, to, deps.services ?? distinctServices);
  if (services?.length === 0) return result;

  // Fail toward alerting: only exceptions that are active right now count.
  const exceptions = input.exceptions.filter((e) => isExceptionActive(e, started));

  const readers = new Map<string, LogReader>();
  let yielded = performance.now();
  // A month is read a day at a time: a page then never sorts the whole month.
  let window = { from: input.range === '30d' ? new Date(to.getTime() - DAY_MS) : from, to };
  let cursor: string | undefined;
  for (;;) {
    const asked = Date.now();
    const page = await query({
      projectId: input.projectIds,
      ...(services ? { service: services } : {}),
      from: window.from,
      to: window.to,
      ...(window.to < to ? { toExclusive: true } : {}),
      sortOrder: 'desc',
      limit: PREVIEW_PAGE_SIZE,
      cursor,
    });
    const took = Date.now() - asked;

    for (const record of page.logs) {
      if (result.scanned >= maxLogs) return stop('max_logs');
      // Every so many logs, and sooner when they are slow to evaluate.
      if (
        result.scanned > 0 &&
        (result.scanned % PREVIEW_DEADLINE_CHECK_EVERY === 0 || performance.now() - yielded > PREVIEW_YIELD_AFTER_MS)
      ) {
        if (now().getTime() >= deadline) return stop('timeout');
        await new Promise((resolve) => setImmediate(resolve));
        yielded = performance.now();
      }
      result.scanned++;
      reached = new Date(record.time);

      const entry = SigmaDetectionEngine.toLogEntry(record);
      const flattened = SigmaDetectionEngine.flatten(entry);
      const resolver = input.resolvers?.get(record.projectId);
      const mapped = resolver ? mappedLog(resolver, entry) : undefined;
      // A rule that gave up on a log, whole or in part, makes the count incomplete.
      let problem: string | null = null;
      const matched = SigmaDetectionEngine.matchRule(
        input.rule,
        entry,
        flattened,
        (_id, message) => (problem = message),
        mapped
      );
      if (problem !== null) {
        result.notEvaluated = (result.notEvaluated ?? 0) + 1;
        result.evaluationError ??= problem;
      }
      if (!matched) continue;

      const reading = () => {
        let read = readers.get(record.projectId);
        if (!read) {
          const context = input.contexts?.get(record.projectId) ?? EMPTY_ENTITY_CONTEXT;
          readers.set(record.projectId, (read = createLogReader(context, resolver ?? null)));
        }
        return read(entry, matched.quiet ?? false);
      };
      if (exceptions.length > 0) {
        const { fields, scope } = exceptionInput(reading(), matched);
        if (exceptions.some((e) => matchesException(fields, e, scope))) {
          result.suppressed++;
          continue;
        }
      }

      result.matches++;
      if (result.samples.length < PREVIEW_MAX_SAMPLES) {
        result.samples.push({
          ...toSample(record, matched.matchedFields ?? {}),
          entities: reading().all.map(({ type, value }) => ({ type, value })),
        });
      }
    }

    const more = page.hasMore && page.nextCursor;
    if (!more) reached = window.from;
    if (!more && window.from <= from) return result;
    if (now().getTime() >= deadline) return stop('timeout');
    if (more) {
      cursor = page.nextCursor;
    } else {
      cursor = undefined;
      window = { from: new Date(Math.max(from.getTime(), window.from.getTime() - DAY_MS)), to: window.from };
    }
    if (took > 0) await pause(Math.min(took, PREVIEW_MAX_PAUSE_MS));
  }
}

async function distinctServices(projectIds: string[], from: Date, to: Date): Promise<string[]> {
  const { values } = await reservoir.distinct({
    field: 'service',
    projectId: projectIds,
    from,
    to,
    limit: PREVIEW_MAX_SERVICES,
  });
  return values;
}

/**
 * The services whose logs the rule can match, when its logsource names one;
 * undefined to read them all. A log always carries its service, so the others
 * could never match.
 */
async function servicesToScan(
  input: PreviewInput,
  from: Date,
  to: Date,
  load: NonNullable<PreviewDeps['services']>
): Promise<string[] | undefined> {
  const service = input.rule.logsource?.service;
  if (!service || String(service).includes('*')) return undefined;
  const all = await load(input.projectIds, from, to);
  if (all.length >= PREVIEW_MAX_SERVICES) return undefined;
  const resolvers = [...(input.resolvers?.values() ?? [])];
  return all.filter(
    (name) =>
      matchesLogsource({ service }, { service: name }) ||
      resolvers.some((resolver) => {
        const mappings = resolver(name)?.full.mappings;
        return mappings && matchesLogsource({ service }, { service: name }, mappings);
      })
  );
}

function toSample(record: StoredLogRecord, matchedFields: Record<string, unknown>): Omit<SigmaPreviewSample, 'entities'> {
  return {
    id: record.id,
    time: new Date(record.time).toISOString(),
    projectId: record.projectId,
    service: record.service,
    level: record.level,
    message: record.message.length > SAMPLE_MESSAGE_MAX ? record.message.slice(0, SAMPLE_MESSAGE_MAX) : record.message,
    matchedFields,
  };
}

export interface PreviewTarget {
  rule: ParsedSigmaRule;
  projectId: string | null;
  /** Set when an override names the projects the rule runs in. */
  projectScope?: string[];
  /** False for a rule that is not stored: it has no exceptions. */
  saved?: boolean;
}

/** The stored rule as the matcher sees it, or null outside the organization. */
export async function loadPreviewTarget(ruleId: string, organizationId: string): Promise<PreviewTarget | null> {
  const row = await db
    .selectFrom('sigma_rules')
    .selectAll()
    .where('id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  if (!row) return null;
  const override = await db
    .selectFrom('sigma_rule_overrides')
    .select(['level', 'project_ids'])
    .where('sigma_rule_id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  const plan = isStale(row) ? planRuleUpgrade(row) : null;
  const stored = (plan?.detection ?? row.detection) as Record<string, any>;
  const counting = plan ? plan.ignoresCount : ignoresCount(row.support_problems);
  return {
    projectId: row.project_id,
    ...(override?.project_ids ? { projectScope: override.project_ids } : {}),
    rule: {
      id: row.id,
      title: row.title,
      description: row.description || undefined,
      level: (override?.level || row.level || 'medium') as ParsedSigmaRule['level'],
      status: (row.status || 'stable') as ParsedSigmaRule['status'],
      logsource: row.logsource as any,
      // As the engine runs it.
      detection: (counting ? withoutCount(stored) : stored) as any,
      organizationId,
      tags: row.tags || undefined,
    },
  };
}

export async function loadPreviewContexts(
  organizationId: string,
  projectIds: string[]
): Promise<Map<string, EntityContext>> {
  const contexts = new Map<string, EntityContext>();
  for (const projectId of projectIds) contexts.set(projectId, await loadEntityContext(organizationId, projectId));
  return contexts;
}

export async function loadPreviewResolvers(
  organizationId: string,
  projectIds: string[]
): Promise<Map<string, LogsourceResolver>> {
  const resolvers = new Map<string, LogsourceResolver>();
  for (const projectId of projectIds) {
    const resolver = await loadLogsourceResolver(organizationId, projectId);
    if (resolver) resolvers.set(projectId, resolver);
  }
  return resolvers;
}

/**
 * The projects an override names, else the rule project when set, else the
 * organization's non-deleted projects.
 */
export async function resolvePreviewProjectIds(
  organizationId: string,
  ruleProjectId: string | null,
  projectScope?: string[]
): Promise<string[]> {
  if (projectScope) {
    const rows = await db
      .selectFrom('projects')
      .select('id')
      .where('id', 'in', projectScope)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .execute();
    return rows.map((r) => r.id);
  }
  if (ruleProjectId) {
    const row = await db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', ruleProjectId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    return row ? [row.id] : [];
  }
  const rows = await db
    .selectFrom('projects')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .execute();
  return rows.map((r) => r.id);
}
