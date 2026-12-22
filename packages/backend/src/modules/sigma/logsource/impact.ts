/**
 * What confirming a mapping would do, before doing it: the active rules it
 * wakes and what they would have detected in recent logs. Nothing is stored
 * and nobody is notified.
 */

import type { QueryParams, QueryResult, StoredLogRecord } from '@logtide/reservoir';
import { db } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { SigmaDetectionEngine, type EngineRule } from '../detection-engine.js';
import { sigmaExceptionsService } from '../exceptions-service.js';
import { exceptionInput, matchesException } from '../exceptions.js';
import { loadEntityContext } from '../../siem/grouping/context.js';
import { createLogReader, type LogReader } from '../../siem/grouping/reader.js';
import { appliesToProject, loadRuleScopes } from '../override-scope.js';
import { createResolver, mappedLog, matchesLogsource, patternMatcher, type LogsourceResolver } from './resolver.js';
import { loadAliasRows, loadMappingRows, assertOwnProject } from './mapping-service.js';
import { ruleFields } from './requirements.js';
import type { LogsourceTarget } from './aliases.js';

export const IMPACT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Logs shared between the matched services, so that a quiet one is not lost. */
export const IMPACT_MAX_LOGS = 10_000;
const IMPACT_MIN_PER_SERVICE = 200;
export const IMPACT_MAX_SERVICES = 100;
export const IMPACT_TIMEOUT_MS = 30_000;
const PAGE_SIZE = 1_000;

export interface MappingImpact {
  /** Active rules that would start to apply or to find something. */
  rulesWoken: number;
  sampleLogs: number;
  detections: number;
  byRule: Array<{ ruleId: string; title: string; level: string; count: number }>;
  /** Logs on which some rule could not be run in full, and the first reason. */
  notEvaluated: number;
  evaluationError: string | null;
  /** Services with logs that the pattern matches. */
  services: string[];
  /** True when not every service or log could be looked at. */
  truncated: boolean;
  from: string;
  to: string;
}

export interface ImpactInput {
  organizationId: string;
  projectId?: string | null;
  servicePattern: string;
  targets: LogsourceTarget[];
}

export async function impactProjectIds(organizationId: string, projectId?: string | null): Promise<string[]> {
  if (projectId) {
    await assertOwnProject(organizationId, projectId);
    return [projectId];
  }
  const rows = await db
    .selectFrom('projects')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .execute();
  return rows.map((r) => r.id);
}

export async function previewMappingImpact(input: ImpactInput): Promise<MappingImpact> {
  const started = Date.now();
  const to = new Date(started);
  const from = new Date(started - IMPACT_WINDOW_MS);
  const impact: MappingImpact = {
    rulesWoken: 0, sampleLogs: 0, detections: 0, byRule: [], services: [], truncated: false,
    notEvaluated: 0, evaluationError: null,
    from: from.toISOString(), to: to.toISOString(),
  };
  const projectIds = await impactProjectIds(input.organizationId, input.projectId);
  if (projectIds.length === 0) return impact;

  const inPattern = patternMatcher(input.servicePattern);
  const all = (await reservoir.distinct({ field: 'service', projectId: projectIds, from, to, limit: 10_000 })).values;
  const matching = all.filter(inPattern).sort();
  impact.truncated = matching.length > IMPACT_MAX_SERVICES;
  impact.services = matching.slice(0, IMPACT_MAX_SERVICES);

  // What applies now and what would, per project.
  const proposed = input.targets.map((t) => ({
    servicePattern: input.servicePattern,
    product: t.product ?? null,
    category: t.category ?? null,
    service: t.service ?? null,
    quietUntil: null,
  }));
  const resolvers = new Map<string, { current: LogsourceResolver; proposed: LogsourceResolver }>();
  for (const projectId of projectIds) {
    const mappings = await loadMappingRows(input.organizationId, projectId);
    const aliases = await loadAliasRows(input.organizationId, projectId);
    const added = !input.projectId || input.projectId === projectId ? proposed : [];
    resolvers.set(projectId, {
      current: createResolver(mappings, aliases, to),
      proposed: createResolver([...mappings, ...added], aliases, to),
    });
  }

  const rules = await SigmaDetectionEngine.loadActiveRules(input.organizationId);
  const scopes = await loadRuleScopes(input.organizationId);
  const exceptions = await sigmaExceptionsService.loadActiveForRules(input.organizationId, rules.map((r) => r.id), to);
  const fieldsOf = new Map<string, Set<string>>();
  const woken = new Set<string>();
  const readers = new Map<string, LogReader>();

  // The rules whose answer the mapping can change, per project and service.
  const candidatesCache = new Map<string, EngineRule[]>();
  const candidates = (projectId: string, service: string): EngineRule[] => {
    const key = `${projectId}\n${service}`;
    let found = candidatesCache.get(key);
    if (found) return found;
    const pair = resolvers.get(projectId)!;
    const now = pair.current(service)?.full;
    const next = pair.proposed(service)?.full;
    found = next
      ? rules.filter((rule) => {
          if (!appliesToProject(rule.projectId ?? null, scopes.get(rule.id), projectId)) return false;
          if (!matchesLogsource(rule.logsource, { service }, next.mappings)) return false;
          if (!matchesLogsource(rule.logsource, { service }, now?.mappings)) {
            woken.add(rule.id);
            return true;
          }
          // It applied already: only new aliases can change what it finds.
          let fields = fieldsOf.get(rule.id);
          if (!fields) fieldsOf.set(rule.id, (fields = ruleFields(rule.detection as Record<string, unknown>)));
          return [...fields].some(
            (f) => next.aliases.has(f) && next.aliases.get(f)!.join() !== now?.aliases.get(f)?.join()
          ) || next.wrappers.length > (now?.wrappers.length ?? 0);
        })
      : [];
    candidatesCache.set(key, found);
    return found;
  };

  // With no logs yet, the rules that would start to apply are still told.
  const named = impact.services.length > 0 ? impact.services : [input.servicePattern.replace(/\*/g, '')];
  for (const projectId of projectIds) {
    for (const service of named) candidates(projectId, service);
  }

  const counts = new Map<string, number>();
  const quota = Math.max(IMPACT_MIN_PER_SERVICE, Math.floor(IMPACT_MAX_LOGS / Math.max(impact.services.length, 1)));
  const deadline = started + IMPACT_TIMEOUT_MS;

  let yielded = performance.now();
  scan: for (const service of impact.services) {
    let cursor: string | undefined;
    let taken = 0;
    while (taken < quota) {
      const params: QueryParams = {
        projectId: projectIds, service, from, to, sortOrder: 'desc',
        limit: Math.min(PAGE_SIZE, quota - taken), cursor,
      };
      const page = (await reservoir.query(params)) as QueryResult<StoredLogRecord>;
      for (const record of page.logs) {
        taken++;
        if (impact.sampleLogs % 100 === 0) {
          if (Date.now() >= deadline) {
            impact.truncated = true;
            break scan;
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        impact.sampleLogs++;
        const pair = resolvers.get(record.projectId);
        if (!pair) continue;
        const list = candidates(record.projectId, record.service);
        if (list.length === 0) continue;

        const entry = SigmaDetectionEngine.toLogEntry(record);
        const flat = SigmaDetectionEngine.flatten(entry);
        const after = mappedLog(pair.proposed, entry);
        const before = mappedLog(pair.current, entry);
        let incomplete = false;
        const failed = (title: string) => (_id: string, message: string) => {
          if (!incomplete) impact.notEvaluated++;
          incomplete = true;
          impact.evaluationError ??= `${title}: ${message}`;
        };
        for (const rule of list) {
          // Many rules or a costly one: by elapsed time, not only every 100 logs.
          if (performance.now() - yielded > 50) {
            if (Date.now() >= deadline) {
              impact.truncated = true;
              break scan;
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
            yielded = performance.now();
          }
          const onError = failed(rule.title);
          const match = SigmaDetectionEngine.matchRule(rule, entry, flat, onError, after);
          if (!match || SigmaDetectionEngine.matchRule(rule, entry, flat, onError, before)) continue;
          const excepted = exceptions.get(rule.id);
          if (excepted?.length) {
            let read = readers.get(record.projectId);
            if (!read) {
              const context = await loadEntityContext(input.organizationId, record.projectId);
              readers.set(record.projectId, (read = createLogReader(context, pair.proposed)));
            }
            const { fields, scope } = exceptionInput(read(entry, match.quiet ?? false), match);
            if (excepted.some((e) => matchesException(fields, e, scope))) continue;
          }
          counts.set(rule.id, (counts.get(rule.id) ?? 0) + 1);
        }
      }
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
  }

  const byId = new Map(rules.map((r) => [r.id, r]));
  impact.byRule = [...counts]
    .map(([ruleId, count]) => ({ ruleId, title: byId.get(ruleId)!.title, level: byId.get(ruleId)!.level ?? 'medium', count }))
    .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
  impact.detections = impact.byRule.reduce((sum, r) => sum + r.count, 0);
  impact.rulesWoken = new Set([...woken, ...counts.keys()]).size;
  return impact;
}
