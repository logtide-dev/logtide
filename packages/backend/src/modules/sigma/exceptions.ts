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
  /** In the order entitiesOf finds them. */
  entities: DetectionEntity[];
  /**
   * Of a detector: every entity counts. Impossible travel is about two
   * addresses it chose itself, and an exception names either.
   */
  either?: boolean;
}

/**
 * The one entity of its type the detection is about, the way grouping chooses
 * it. The others do not count: a client adds a header with an address of its
 * choice, and must not be excepted for it.
 */
function mainEntity(entities: DetectionEntity[], type: DetectionEntity['type']): string | undefined {
  const all = entities.filter((e) => e.type === type);
  return (all.find((e) => e.isPublicIp) ?? all[0])?.value;
}

function valueOf(flattened: Record<string, any>, field: string, scope: () => ExceptionScope): unknown {
  const type = ENTITY_FIELD[field];
  if (type) {
    const { entities, either } = scope();
    return either ? entities.filter((e) => e.type === type).map((e) => e.value) : mainEntity(entities, type);
  }
  return flattened[field];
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

export type PartitionableMatch = {
  logIndex: number;
  /** Fields found under another name, so that exceptions can use the rule's. */
  aliased?: Record<string, unknown>;
} & ({ sigmaRuleId: string } | { source: DetectionSource });

/** What an exception compares: the fields as the rule read them, and the entities. */
export function exceptionInput(
  reading: { fields: Record<string, any>; all: DetectionEntity[] },
  match: { aliased?: Record<string, unknown>; source?: DetectionSource }
): { fields: Record<string, any>; scope: ExceptionScope } {
  return {
    fields: match.aliased ? { ...reading.fields, ...match.aliased } : reading.fields,
    scope: { entities: reading.all, either: match.source?.kind === 'detector' },
  };
}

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
  read?: (match: M) => { fields: Record<string, any>; all: DetectionEntity[] }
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

    let input: { fields: Record<string, any>; scope?: ExceptionScope };
    if (read) {
      input = exceptionInput(read(match), match);
    } else {
      let flat = flatCache.get(match.logIndex);
      if (!flat) flatCache.set(match.logIndex, (flat = SigmaDetectionEngine.flatten(logs[match.logIndex])));
      input = { fields: match.aliased ? { ...match.aliased, ...flat } : flat };
    }
    const hit = candidates.find((e) => matchesException(input.fields, e, input.scope));
    if (hit) {
      suppressed.set(hit.id, (suppressed.get(hit.id) ?? 0) + 1);
    } else {
      kept.push(match);
    }
  }

  return { kept, suppressed };
}
