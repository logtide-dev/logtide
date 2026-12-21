// ============================================================================
// TimescaleDB JSON key resolution (spec 5.3, plan S4 and S5)
// ============================================================================
// One resolver for log `metadata` and span `attributes`/`resource_attributes`.
// A key without `.` is `col->key`. A key with `.` resolves like
// `resolveMetadataPath`: the candidate key sequences of the shared
// `metadataPathCandidates`, in order, the first that exists wins. Each
// candidate is a chain of `->` with text keys, which reads object members
// only (it never indexes an array). Values compare by their S5 text form:
// strings, numbers (`500`) and booleans (`true`); null, objects and arrays
// have no text, so they never equal, contain or list-match a value. Negative
// operators with `include_missing` match records where the key does not
// resolve (or has no text); with `include_missing: false` the key must
// resolve, whatever its value.
//
// Keys, paths and values are always bound parameters; only the column name
// is interpolated, and it comes from a fixed allowlist. A dotted key binds
// one `text[]` holding the keys of every candidate, read by position.

import { DECIMAL_NUMBER_PATTERN, metadataPathCandidates } from '@logtide/shared';
import type { MetadataFilter } from '../../core/types.js';
import { isNumericMetadataFilter, numericFilterBound } from '../../core/numeric-filter.js';
import { attributeEqualitySql } from './attribute-equality.js';
import { escapeIlike } from './text-query.js';

export type JsonColumn = 'metadata' | 'attributes' | 'resource_attributes' | 's.attributes' | 's.resource_attributes';

const JSON_COLUMNS = new Set<string>(['metadata', 'attributes', 'resource_attributes', 's.attributes', 's.resource_attributes']);

function checkColumn(column: string): void {
  if (!JSON_COLUMNS.has(column)) throw new Error('Unsupported JSON column');
}

/** The SQL that reads one bound key. */
export interface BoundJsonKey {
  /** The jsonb value the key resolves to (SQL NULL when it does not resolve). */
  value: string;
  /** S5 text of the resolved value: NULL when missing, null, an object or an array. */
  text: string;
  /** True when the key resolves, whatever its value (JSON null included). */
  exists: string;
}

/**
 * Binds `key` against `column` from parameter `idx`: a plain key binds the
 * key, a dotted key one `text[]` with the keys of every candidate in order.
 */
export function bindJsonKey(
  column: JsonColumn,
  key: string,
  idx: number,
): { key: BoundJsonKey; values: unknown[]; nextIdx: number } {
  checkColumn(column);
  if (!key.includes('.')) {
    const value = `${column}->$${idx}`;
    return {
      key: { value, text: scalarTextExpr(value), exists: `${column} ? $${idx}` },
      values: [key],
      nextIdx: idx + 1,
    };
  }
  const flat: string[] = [];
  const chains = metadataPathCandidates(key).map((keys) => {
    let chain = column as string;
    for (const k of keys) {
      flat.push(k);
      chain += ` -> ($${idx}::text[])[${flat.length}]`;
    }
    return chain;
  });
  const value = `COALESCE(${chains.join(', ')})`;
  return {
    key: { value, text: scalarTextExpr(value), exists: `(${value}) IS NOT NULL` },
    values: [flat],
    nextIdx: idx + 1,
  };
}

/** S5 text form of a jsonb expression: strings, numbers and booleans; NULL for null, objects and arrays. */
export function scalarTextExpr(jsonbExpr: string): string {
  return `CASE WHEN jsonb_typeof(${jsonbExpr}) IN ('string', 'number', 'boolean') THEN (${jsonbExpr}) #>> '{}' END`;
}

const MAX_DOUBLE_LIMIT = '1.7976931348623158079372897140530341508e308';
// Half of the smallest denormal: everything below rounds to zero, as a double does.
const MIN_DOUBLE_LIMIT = '2.4703282292062327e-324';

/** A plain decimal text (the pattern already matched) as float8: NULL above the double range, 0 below it. Never raises. */
function decimalTextToDouble(text: string): string {
  const number = `(${text})::numeric`;
  return `CASE`
    // An exponent of 5 or more digits is outside what numeric reads.
    + ` WHEN ${text} ~ '[eE][+-]?0*[1-9][0-9]{4,}$' THEN CASE`
    + ` WHEN ${text} ~ '^-?0+([.]0+)?[eE]' OR ${text} ~ '[eE]-' THEN 0::float8 END`
    + ` WHEN abs(${number}) >= ${MAX_DOUBLE_LIMIT}::numeric THEN NULL`
    + ` WHEN abs(${number}) < ${MIN_DOUBLE_LIMIT}::numeric THEN 0::float8`
    + ` ELSE ${number}::float8 END`;
}

/**
 * The double a jsonb value stands for: a JSON number, or a string matching
 * DECIMAL_NUMBER_PATTERN that is finite; NULL for anything else. Each cast
 * sits inside a CASE branch that only reads values it can cast.
 */
export function numericValueExpr(jsonbExpr: string): string {
  const text = `(${jsonbExpr} #>> '{}')`;
  return `CASE jsonb_typeof(${jsonbExpr}) WHEN 'number' THEN ${decimalTextToDouble(text)}`
    + ` WHEN 'string' THEN CASE WHEN ${text} ~ '${DECIMAL_NUMBER_PATTERN}' THEN ${decimalTextToDouble(text)} END END`;
}

/**
 * WHERE conditions for metadata (or span attribute) filters, AND-ed, bound
 * from `startIdx`: per filter the key (see bindJsonKey), then the value or
 * value list.
 */
export function compileJsonFilters(
  filters: MetadataFilter[],
  column: JsonColumn,
  startIdx: number,
): { conditions: string[]; values: unknown[]; nextIdx: number } {
  checkColumn(column);
  const conditions: string[] = [];
  const values: unknown[] = [];
  let idx = startIdx;

  const bind = (value: unknown): string => {
    values.push(value);
    return `$${idx++}`;
  };
  const bindKey = (key: string): BoundJsonKey => {
    const bound = bindJsonKey(column, key, idx);
    values.push(...bound.values);
    idx = bound.nextIdx;
    return bound.key;
  };

  for (const f of filters) {
    if (isNumericMetadataFilter(f)) {
      // Never an index: the stored text of the equality indexes says nothing about order.
      const operator = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[f.op as 'gt'];
      const { value } = bindKey(f.key);
      conditions.push(`(${numericValueExpr(value)} ${operator} ${bind(numericFilterBound(f))}::float8)`);
      continue;
    }
    // Span attributes have an index for equality, logs `metadata` does not.
    if (column !== 'metadata' && (f.op === 'equals' || f.op === 'in')) {
      const wanted = f.op === 'in' ? f.values : [f.value];
      const indexed = attributeEqualitySql(column, f.key, wanted, bind, () => `${bindKey(f.key).text} = ANY(${bind(wanted)}::text[])`);
      if (indexed) {
        conditions.push(indexed);
        continue;
      }
    }
    const { text, exists } = bindKey(f.key);

    switch (f.op) {
      case 'equals':
        conditions.push(`(${text} = ${bind(f.value)})`);
        break;
      case 'not_equals': {
        // A value without text (null, object, array) differs from every value.
        const differs = `${text} IS DISTINCT FROM ${bind(f.value)}`;
        conditions.push(f.include_missing ? `(${differs})` : `(${exists} AND ${differs})`);
        break;
      }
      case 'in':
        conditions.push(`(${text} = ANY(${bind(f.values)}))`);
        break;
      case 'not_in': {
        const outside = `(${text} IS NULL OR ${text} <> ALL(${bind(f.values)}))`;
        conditions.push(f.include_missing ? outside : `(${exists} AND ${outside})`);
        break;
      }
      case 'exists':
        conditions.push(`(${exists})`);
        break;
      case 'not_exists':
        // `col ? key` is NULL on a NULL column (logs without metadata, spans
        // without attributes), and NOT NULL would drop the record.
        conditions.push(`(${column} IS NULL OR NOT (${exists}))`);
        break;
      case 'contains':
        conditions.push(`(${text} ILIKE ${bind(`%${escapeIlike(f.value ?? '')}%`)})`);
        break;
      default:
        throw new RangeError(`Unknown filter operator ${String(f.op)}`);
    }
  }

  return { conditions, values, nextIdx: idx };
}
