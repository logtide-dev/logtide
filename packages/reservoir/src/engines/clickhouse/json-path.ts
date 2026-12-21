// ============================================================================
// ClickHouse JSON key resolution and scalar text (plan S4, S5)
// ============================================================================
// Metadata and span attributes are JSON strings. A key resolves like
// `resolveMetadataPath`: through the first present candidate key sequence of
// the shared `metadataPathCandidates` (the literal key first). String
// arguments of the JSON functions read object members only, so a path never
// indexes an array. Values compare by their scalar text: strings as they
// are, numbers by their JSON text, booleans as `true`/`false`; null, objects
// and arrays have no text. Every key and value travels as a query parameter.

import { DECIMAL_NUMBER_PATTERN, metadataPathCandidates } from '@logtide/shared';
import { attributeIndexHint } from './attribute-index.js';
import type { MetadataFilter } from '../../core/types.js';
import { numericFilterBound } from '../../core/numeric-filter.js';

export type ChJsonColumn = 'metadata' | 'attributes' | 'resource_attributes';

const JSON_COLUMNS: ReadonlySet<string> = new Set<ChJsonColumn>(['metadata', 'attributes', 'resource_attributes']);

/** SQL placeholders of a key: one placeholder list per candidate key sequence, in precedence order. */
export interface ChJsonKeyParams {
  candidates: string[][];
}

function checkColumn(column: string): void {
  if (!JSON_COLUMNS.has(column)) throw new Error('Unsupported JSON column');
}

/**
 * Binds a key as query parameters for the candidates of the shared
 * `metadataPathCandidates`: `name` holds the whole key and `<name>s<j>` every
 * other distinct key string, numbered in order of first use.
 */
export function bindJsonKey(key: string, name: string, queryParams: Record<string, unknown>): ChJsonKeyParams {
  const placeholders = new Map<string, string>();
  const placeholder = (k: string): string => {
    let p = placeholders.get(k);
    if (!p) {
      const paramName = placeholders.size === 0 ? name : `${name}s${placeholders.size - 1}`;
      queryParams[paramName] = k;
      p = `{${paramName}:String}`;
      placeholders.set(k, p);
    }
    return p;
  };
  placeholder(key);
  return { candidates: metadataPathCandidates(key).map((keys) => keys.map(placeholder)) };
}

/** Scalar text (see chScalarTextExpr) of a key resolved against a JSON column. */
export function chJsonScalarExpr(column: ChJsonColumn, keyParams: ChJsonKeyParams): string {
  return chScalarTextExpr(chJsonRawExpr(column, keyParams));
}

/** The raw JSON text of the resolved value (the first candidate present), `''` when the key does not resolve. */
export function chJsonRawExpr(column: ChJsonColumn, keyParams: ChJsonKeyParams): string {
  checkColumn(column);
  const raws = keyParams.candidates.map((keys) => `JSONExtractRaw(${column}, ${keys.join(', ')})`);
  if (raws.length === 1) return raws[0];
  const branches = keyParams.candidates
    .slice(0, -1)
    .map((keys, i) => `JSONHas(${column}, ${keys.join(', ')}), ${raws[i]}`);
  return `multiIf(${branches.join(', ')}, ${raws[raws.length - 1]})`;
}

/** Whether the key resolves (some candidate present, with any value, null included). */
export function chJsonExistsExpr(column: ChJsonColumn, keyParams: ChJsonKeyParams): string {
  checkColumn(column);
  const has = keyParams.candidates.map((keys) => `JSONHas(${column}, ${keys.join(', ')})`);
  return has.length === 1 ? has[0] : `(${has.join(' OR ')})`;
}

/** Scalar text of a raw JSON value as Nullable(String): NULL for missing, null, objects and arrays. */
export function chScalarTextExpr(raw: string): string {
  return `multiIf(${raw} = '' OR ${raw} = 'null' OR startsWith(${raw}, '{') OR startsWith(${raw}, '['), NULL, startsWith(${raw}, '"'), JSONExtractString(${raw}), ${raw})`;
}

export const CH_COMPARISON_OPERATORS = { gt: '>', gte: '>=', lt: '<', lte: '<=' } as const;

/**
 * The double a scalar text stands for, Nullable(Float64): only text matching
 * DECIMAL_NUMBER_PATTERN that stays finite; NULL for anything else (the
 * parse functions of ClickHouse also read inf, nan and hex). `pattern` is a
 * String parameter holding the pattern.
 */
export function chNumberExpr(scalarText: string, pattern: string): string {
  return `if(match(${scalarText}, ${pattern}), if(isFinite(toFloat64OrNull(${scalarText})), toFloat64OrNull(${scalarText}), NULL), NULL)`;
}

/**
 * Compiles metadata filters over one JSON column into WHERE predicates
 * (ANDed by the caller). Parameters are `<prefix>k<i>` (key),
 * `<prefix>k<i>s<j>` (the other key strings of a dotted key) and `<prefix>v<i>` (value or
 * list). Negative operators match records where the key does not resolve
 * unless `include_missing` is explicitly false.
 */
export function compileJsonFilters(
  filters: MetadataFilter[],
  column: ChJsonColumn,
  queryParams: Record<string, unknown>,
  prefix: string,
): string[] {
  checkColumn(column);
  return filters.map((f, i) => {
    const keyParams = bindJsonKey(f.key, `${prefix}k${i}`, queryParams);
    const exists = chJsonExistsExpr(column, keyParams);
    const scalar = chJsonScalarExpr(column, keyParams);
    const valueName = `${prefix}v${i}`;
    const value = (): string => {
      queryParams[valueName] = f.value ?? '';
      return `{${valueName}:String}`;
    };
    const values = (): string => {
      queryParams[valueName] = [...(f.values ?? [])];
      return `{${valueName}:Array(String)}`;
    };
    // `attributes` of spans has a skip index for equality; parts without it ignore the hint.
    const hinted = (wanted: string[], predicate: string): string => {
      const hint = column === 'attributes' ? attributeIndexHint(f.key, wanted, `${prefix}h${i}`, queryParams) : null;
      return hint ? `(${hint} AND ${predicate})` : predicate;
    };
    const keepMissing = f.include_missing !== false;

    // Order comparisons never use the equality skip index.
    if (f.op === 'gt' || f.op === 'gte' || f.op === 'lt' || f.op === 'lte') {
      queryParams[`${prefix}n${i}`] = numericFilterBound(f);
      queryParams[`${prefix}x${i}`] = DECIMAL_NUMBER_PATTERN;
      return `ifNull(${chNumberExpr(scalar, `{${prefix}x${i}:String}`)} ${CH_COMPARISON_OPERATORS[f.op]} {${prefix}n${i}:Float64}, 0)`;
    }

    switch (f.op) {
      case 'equals':
        return hinted([f.value ?? ''], `${scalar} = ${value()}`);
      case 'in':
        return hinted(f.values ?? [], `${scalar} IN ${values()}`);
      // A value without text (null, object, array) differs from every value,
      // so include_missing: false keeps it as long as the key resolves.
      case 'not_equals': {
        const differs = `ifNull(${scalar} != ${value()}, 1)`;
        return keepMissing ? `(NOT (${exists}) OR ${differs})` : `(${exists} AND ${differs})`;
      }
      case 'not_in': {
        const outside = `ifNull(${scalar} NOT IN ${values()}, 1)`;
        return keepMissing ? `(NOT (${exists}) OR ${outside})` : `(${exists} AND ${outside})`;
      }
      case 'exists':
        return exists;
      case 'not_exists':
        return `NOT (${exists})`;
      case 'contains':
        return `ifNull(positionCaseInsensitiveUTF8(${scalar}, ${value()}), 0) > 0`;
      default:
        throw new RangeError(`Unknown filter operator ${String(f.op)}`);
    }
  });
}
