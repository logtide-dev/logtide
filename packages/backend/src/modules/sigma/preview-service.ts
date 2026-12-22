import type { QueryParams, QueryResult, StoredLogRecord } from '@logtide/reservoir';
import type { SigmaPreviewSample, SigmaRulePreviewResult } from '@logtide/shared';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { SigmaDetectionEngine } from './detection-engine.js';
import { exceptionInput, isExceptionActive, matchesException, type ActiveException } from './exceptions.js';
import type { ParsedSigmaRule } from './types.js';
import { ignoresCount, isStale, planRuleUpgrade, withoutCount } from './rule-upgrade.js';
import { mappedLog, type LogsourceResolver } from './logsource/resolver.js';
import { loadLogsourceResolver } from './logsource/mapping-service.js';
import { loadEntityContext } from '../siem/grouping/context.js';
import { EMPTY_ENTITY_CONTEXT, type EntityContext } from '../siem/grouping/entity.js';
import { createLogReader, type LogReader } from '../siem/grouping/reader.js';

export const PREVIEW_MAX_LOGS = 50_000;
export const PREVIEW_PAGE_SIZE = 1_000;
export const PREVIEW_TIMEOUT_MS = 30_000;
export const PREVIEW_MAX_SAMPLES = 20;
/** The deadline is also checked every this many scanned records. */
export const PREVIEW_DEADLINE_CHECK_EVERY = 100;
const SAMPLE_MESSAGE_MAX = 500;

const RANGE_MS = { '24h': 24 * 3_600_000, '7d': 7 * 24 * 3_600_000 } as const;

export interface PreviewInput {
  organizationId: string;
  rule: ParsedSigmaRule;
  projectIds: string[];
  range: '24h' | '7d';
  exceptions: ActiveException[];
  /** Mappings and aliases of each project that has them. */
  resolvers?: Map<string, LogsourceResolver>;
  /** Proxies of each project, for the exceptions that look at an address. */
  contexts?: Map<string, EntityContext>;
}

export interface PreviewDeps {
  query?: (params: QueryParams) => Promise<QueryResult<StoredLogRecord>>;
  now?: () => Date;
}

/**
 * Run one rule against recent history. Reads logs only through
 * `reservoir.query` (cursor paging), so it works on every storage engine.
 * Scans at most PREVIEW_MAX_LOGS logs and stops after PREVIEW_TIMEOUT_MS,
 * reporting a partial scan instead of failing.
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

  const result: SigmaRulePreviewResult = {
    range: input.range,
    from: from.toISOString(),
    to: to.toISOString(),
    scanned: 0,
    matches: 0,
    suppressed: 0,
    truncated: false,
    truncatedReason: null,
    samples: [],
  };
  if (input.projectIds.length === 0) return result;

  // Fail toward alerting: only exceptions that are active right now count.
  const exceptions = input.exceptions.filter((e) => isExceptionActive(e, started));

  const readers = new Map<string, LogReader>();
  let cursor: string | undefined;
  for (;;) {
    const page = await query({
      projectId: input.projectIds,
      from,
      to,
      sortOrder: 'desc',
      limit: PREVIEW_PAGE_SIZE,
      cursor,
    });

    for (const record of page.logs) {
      if (result.scanned >= PREVIEW_MAX_LOGS) {
        result.truncated = true;
        result.truncatedReason = 'max_logs';
        return result;
      }
      if (
        result.scanned > 0 &&
        result.scanned % PREVIEW_DEADLINE_CHECK_EVERY === 0 &&
        now().getTime() >= deadline
      ) {
        result.truncated = true;
        result.truncatedReason = 'timeout';
        return result;
      }
      result.scanned++;

      const entry = SigmaDetectionEngine.toLogEntry(record);
      const flattened = SigmaDetectionEngine.flatten(entry);
      const resolver = input.resolvers?.get(record.projectId);
      const mapped = resolver ? mappedLog(resolver, entry) : undefined;
      const matched = SigmaDetectionEngine.matchRule(input.rule, entry, flattened, undefined, mapped);
      if (!matched) continue;

      if (exceptions.length > 0) {
        let read = readers.get(record.projectId);
        if (!read) {
          const context = input.contexts?.get(record.projectId) ?? EMPTY_ENTITY_CONTEXT;
          readers.set(record.projectId, (read = createLogReader(context, resolver ?? null)));
        }
        const { fields, scope } = exceptionInput(read(entry, matched.quiet ?? false), matched);
        if (exceptions.some((e) => matchesException(fields, e, scope))) {
          result.suppressed++;
          continue;
        }
      }

      result.matches++;
      if (result.samples.length < PREVIEW_MAX_SAMPLES) {
        result.samples.push(toSample(record, matched.matchedFields ?? {}));
      }
    }

    if (!page.hasMore || !page.nextCursor) return result;

    if (now().getTime() >= deadline) {
      result.truncated = true;
      result.truncatedReason = 'timeout';
      return result;
    }
    cursor = page.nextCursor;
  }
}

function toSample(record: StoredLogRecord, matchedFields: Record<string, unknown>): SigmaPreviewSample {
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
