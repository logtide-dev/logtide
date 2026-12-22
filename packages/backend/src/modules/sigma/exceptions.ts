import type { ExceptionCondition } from '@logtide/shared';
import { addressMatcher, parseAddress } from '../siem/grouping/address.js';
import { EMPTY_ENTITY_CONTEXT, entitiesOf, type DetectionEntity } from '../siem/grouping/entity.js';
import { sourceId, type DetectionSource } from '../siem/detection-source.js';
import { SigmaDetectionEngine, type LogEntry } from './detection-engine.js';

/**
 * Pure rule-exception matching. No DB access: callers load the exceptions
 * and pass them in.
 *
 * Every function here fails toward alerting: an expired exception is never
 * active, and a condition on a field the log does not carry never matches.
 */

export interface ActiveException {
  id: string;
  ruleId: string;
  conditions: ExceptionCondition[];
  expiresAt: Date | null;
}

export function isExceptionActive(e: { expiresAt: Date | null }, now: Date): boolean {
  return e.expiresAt === null || e.expiresAt.getTime() > now.getTime();
}

/** Comparable string forms of a field value, or null when it cannot match. */
function candidateStrings(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  const items = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of items) {
    if (item === undefined || item === null) continue;
    if (typeof item === 'object') continue;
    out.push(String(item).toLowerCase());
  }
  return out.length > 0 ? out : null;
}

const ENTITY_FIELD: Record<string, DetectionEntity['type']> = {
  'entity.ip': 'ip',
  'entity.user': 'user',
  'entity.host': 'host',
};

/** What a condition can look at besides the fields of the log. */
export interface ExceptionScope {
  entities: DetectionEntity[];
  /** Other names of a field; the exact one wins. */
  aliases?: Map<string, string[]>;
}

function valueOf(flattened: Record<string, any>, field: string, scope: () => ExceptionScope): unknown {
  const type = ENTITY_FIELD[field];
  if (type) return scope().entities.filter((e) => e.type === type).map((e) => e.value);
  if (flattened[field] !== undefined && flattened[field] !== null) return flattened[field];
  const alias = scope().aliases?.get(field)?.find((name) => flattened[name] !== undefined);
  return alias === undefined ? undefined : flattened[alias];
}

function conditionMatches(
  flattened: Record<string, any>,
  cond: ExceptionCondition,
  scope: () => ExceptionScope
): boolean {
  const candidates = candidateStrings(valueOf(flattened, cond.field, scope));
  if (!candidates) return false;

  if (cond.operator === 'cidr') {
    const ranges = addressMatcher(cond.values);
    return candidates.some((c) => {
      const address = parseAddress(c);
      return address !== null && ranges.has(address);
    });
  }

  const wanted = cond.values.map((v) => v.toLowerCase());
  switch (cond.operator) {
    case 'equals':
      return candidates.some((c) => c === wanted[0]);
    case 'contains':
      return wanted[0] !== undefined && candidates.some((c) => c.includes(wanted[0]));
    case 'in':
      return candidates.some((c) => wanted.includes(c));
    default:
      return false;
  }
}

/** All conditions are AND-ed. An exception without conditions never matches. */
export function matchesException(
  flattened: Record<string, any>,
  e: { conditions: ExceptionCondition[] },
  scope?: ExceptionScope
): boolean {
  if (e.conditions.length === 0) return false;
  // Without a scope the entities are read from the flattened log itself.
  const known = (): ExceptionScope =>
    (scope ??= {
      entities: entitiesOf(
        { ...flattened, message: String(flattened.message ?? ''), metadata: flattened },
        EMPTY_ENTITY_CONTEXT
      ).all,
    });
  return e.conditions.every((cond) => conditionMatches(flattened, cond, known));
}

export type PartitionableMatch = { logIndex: number } & ({ sigmaRuleId: string } | { source: DetectionSource });

/**
 * Split matches into kept ones and the per-exception count of suppressed
 * ones. A match is suppressed by the first active exception of its own rule
 * that matches its log.
 */
export function partitionMatches<M extends PartitionableMatch>(
  matches: M[],
  logs: LogEntry[],
  exceptions: Map<string, ActiveException[]> | ActiveException[],
  now: Date,
  entitiesFor?: (logIndex: number) => DetectionEntity[]
): { kept: M[]; suppressed: Map<string, number> } {
  const byRule = new Map<string, ActiveException[]>();
  if (exceptions instanceof Map) {
    for (const [ruleId, list] of exceptions) byRule.set(ruleId, list);
  } else {
    for (const e of exceptions) {
      const list = byRule.get(e.ruleId) ?? [];
      list.push(e);
      byRule.set(e.ruleId, list);
    }
  }

  const kept: M[] = [];
  const suppressed = new Map<string, number>();
  const flatCache = new Map<number, Record<string, any>>();

  for (const match of matches) {
    const ruleId = 'source' in match ? sourceId(match.source) : match.sigmaRuleId;
    const candidates = (byRule.get(ruleId) ?? []).filter((e) =>
      isExceptionActive(e, now)
    );
    if (candidates.length === 0) {
      kept.push(match);
      continue;
    }

    let flat = flatCache.get(match.logIndex);
    if (!flat) {
      flat = SigmaDetectionEngine.flatten(logs[match.logIndex]);
      flatCache.set(match.logIndex, flat);
    }
    const flatLog = flat;

    const scope = entitiesFor && { entities: entitiesFor(match.logIndex) };
    const hit = candidates.find((e) => matchesException(flatLog, e, scope));
    if (hit) {
      suppressed.set(hit.id, (suppressed.get(hit.id) ?? 0) + 1);
    } else {
      kept.push(match);
    }
  }

  return { kept, suppressed };
}
