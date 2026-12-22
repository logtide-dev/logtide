/**
 * Where a detection comes from: a Sigma rule, a detector (impossible travel,
 * log volume) or a rule of an external tool (a row of external_rules, one per
 * receiver and rule). Exactly one of the three columns of a detection is set.
 *
 * The source id is the UUID grouping keys, mutes, exceptions and the risk score
 * use for "the same rule". UUIDs of the three tables never collide.
 */
import { sql, type ExpressionBuilder, type RawBuilder, type SqlBool } from 'kysely';
import type { DetectionSourceKind } from '@logtide/shared';
import type { Database } from '../../database/types.js';

export type DetectionSource =
  | { kind: 'sigma'; ruleId: string }
  | { kind: 'detector'; detectorId: string }
  | { kind: 'external'; externalRuleId: string };

export interface SourceColumns {
  sigma_rule_id: string | null;
  detector_id: string | null;
  external_rule_id: string | null;
}

export const SOURCE_COLUMNS = ['sigma_rule_id', 'detector_id', 'external_rule_id'] as const;

export function sourceId(source: DetectionSource): string {
  switch (source.kind) {
    case 'sigma':
      return source.ruleId;
    case 'detector':
      return source.detectorId;
    case 'external':
      return source.externalRuleId;
  }
}

export function sourceColumns(source: DetectionSource): SourceColumns {
  return {
    sigma_rule_id: source.kind === 'sigma' ? source.ruleId : null,
    detector_id: source.kind === 'detector' ? source.detectorId : null,
    external_rule_id: source.kind === 'external' ? source.externalRuleId : null,
  };
}

export function sourceFor(kind: DetectionSourceKind, id: string): DetectionSource {
  if (kind === 'sigma') return { kind, ruleId: id };
  if (kind === 'detector') return { kind, detectorId: id };
  return { kind, externalRuleId: id };
}

export function sourceOf(row: SourceColumns): DetectionSource {
  if (row.detector_id) return { kind: 'detector', detectorId: row.detector_id };
  if (row.external_rule_id) return { kind: 'external', externalRuleId: row.external_rule_id };
  return { kind: 'sigma', ruleId: row.sigma_rule_id! };
}

export function sourceIdOf(row: SourceColumns): string {
  return (row.sigma_rule_id ?? row.detector_id ?? row.external_rule_id)!;
}

/** The source id in SQL, to select, group or compare; `table` is the alias of detection_events. */
export function sourceIdSql(table?: string): RawBuilder<string> {
  const column = (name: string) => sql.ref(table ? `${table}.${name}` : name);
  return sql<string>`coalesce(${column('sigma_rule_id')}, ${column('detector_id')}, ${column('external_rule_id')})`;
}

/** Rows of any of these sources, in a form the index of each column serves. */
export function fromSources<T extends 'detection_events' | 'sigma_rule_exceptions'>(ids: string[], table?: string) {
  return (eb: ExpressionBuilder<Database, T>) => {
    const any = sql<string>`ANY(${ids}::uuid[])`;
    const column = (name: string) => (table ? `${table}.${name}` : name) as never;
    return eb.or(SOURCE_COLUMNS.map((name) => eb(column(name), '=', any as never))) as ReturnType<typeof eb.val<SqlBool>>;
  };
}
