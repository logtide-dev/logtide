// ============================================================================
// MongoDB JSON key resolution and scalar text (plan S4, S5)
// ============================================================================
// Metadata (logs) and attribute (spans) filters compare the TEXT form of the
// value the key resolves to, the `resolveMetadataPath` + `metadataValueText`
// rules of the shared matcher:
// - a key without `.` is `obj[key]`; a dotted key resolves through the first
//   present candidate key sequence of the shared `metadataPathCandidates`
//   (the literal key first), walked through objects only;
// - strings are themselves, numbers and booleans their text (`500`, `true`),
//   null, objects and arrays have no text;
// - negative operators match records where the key does not resolve, unless
//   `include_missing` is explicitly false.
//
// Keys without `.` (and not starting with `$`) use native operators on
// `<root>.<key>` so indexes stay usable; numbers and booleans are matched
// through extra `$in` candidates. Dot notation alone is never used for a
// dotted key: it cannot see literal keys such as `http.status_code`, so those
// keys (and `$`-prefixed ones, and every `contains`) go through `$expr`.

import type { Document } from 'mongodb';
import { DECIMAL_NUMBER_PATTERN, metadataPathCandidates } from '@logtide/shared';
import type { MetadataFilter } from '../../core/types.js';
import { isNumericMetadataFilter, numericFilterBound } from '../../core/numeric-filter.js';
import { escapeRegex } from './text-query.js';

export type MgJsonRoot = 'metadata' | 'attributes' | 'resource_attributes';

const ROOTS: ReadonlySet<string> = new Set<MgJsonRoot>(['metadata', 'attributes', 'resource_attributes']);

function rootRef(root: MgJsonRoot): string {
  if (!ROOTS.has(root)) throw new Error('Unsupported JSON root');
  return `$${root}`;
}

/**
 * `input[name]` when `input` is an object, otherwise missing (`$getField`
 * errors on non-objects). The input is bound once so nested segments grow
 * the expression linearly.
 */
function fieldOf(input: unknown, name: string): Document {
  return {
    $let: {
      vars: { o: input },
      in: {
        $cond: [
          { $eq: [{ $type: '$$o' }, 'object'] },
          { $getField: { field: { $literal: name }, input: '$$o' } },
          '$$REMOVE',
        ],
      },
    },
  };
}

/**
 * The value `key` resolves to under `root` (S4), as an aggregation
 * expression; missing when it does not resolve. A dotted key takes the first
 * present candidate key sequence of the shared `metadataPathCandidates`
 * (the literal key first), each walked through objects only.
 */
export function resolvedValueExpr(root: MgJsonRoot, key: string): Document {
  const ref = rootRef(root);
  const candidates = metadataPathCandidates(key).map(
    (keys) => keys.reduce<unknown>((acc, k) => fieldOf(acc, k), ref) as Document,
  );
  return candidates.reduceRight((rest, candidate) => ({
    $let: {
      vars: { c: candidate },
      in: { $cond: [{ $ne: [{ $type: '$$c' }, 'missing'] }, '$$c', rest] },
    },
  }));
}

/** S5 text form of `expr`: strings as they are, numbers and booleans via `$toString`, anything else null. */
export function scalarTextExpr(expr: Document): Document {
  return {
    $let: {
      vars: { v: expr },
      in: {
        $switch: {
          branches: [
            { case: { $eq: [{ $type: '$$v' }, 'string'] }, then: '$$v' },
            { case: { $in: [{ $type: '$$v' }, ['int', 'long', 'double', 'decimal', 'bool']] }, then: { $toString: '$$v' } },
          ],
          default: null,
        },
      },
    },
  };
}

/** DECIMAL_NUMBER_PATTERN for PCRE, where `$` also matches before a final newline. */
const DECIMAL_NUMBER_REGEX = DECIMAL_NUMBER_PATTERN.replace(/\$$/, '\\z');

/** `x` as a double when it is a finite one, else null (a failed conversion is null, never an error). */
function finiteDouble(x: unknown): Document {
  return {
    $let: {
      vars: { d: { $convert: { input: x, to: 'double', onError: null, onNull: null } } },
      in: { $cond: [{ $and: [{ $gt: ['$$d', -Infinity] }, { $lt: ['$$d', Infinity] }] }, '$$d', null] },
    },
  };
}

/**
 * The double a resolved value stands for: a number, or a string matching
 * DECIMAL_NUMBER_PATTERN that is finite; null for anything else (never an
 * error). A string the conversion refuses but whose value is zero or below
 * the double range (`0e5`, `1e-999`) is 0.
 */
export function numericValueExpr(resolved: Document): Document {
  return {
    $let: {
      vars: { v: resolved },
      in: {
        $switch: {
          branches: [
            { case: { $in: [{ $type: '$$v' }, ['int', 'long', 'double', 'decimal']] }, then: finiteDouble('$$v') },
            {
              case: { $eq: [{ $type: '$$v' }, 'string'] },
              then: {
                $cond: [
                  { $regexMatch: { input: '$$v', regex: DECIMAL_NUMBER_REGEX } },
                  {
                    $let: {
                      vars: { d: finiteDouble('$$v') },
                      in: {
                        $cond: [
                          { $ne: ['$$d', null] },
                          '$$d',
                          { $cond: [{ $or: [{ $regexMatch: { input: '$$v', regex: '^-?0+([.]0+)?[eE]' } }, { $regexMatch: { input: '$$v', regex: '[eE]-' } }, { $regexMatch: { input: '$$v', regex: '^-?0*[.]0{300,}' } }] }, 0, null] },
                        ],
                      },
                    },
                  },
                  null,
                ],
              },
            },
          ],
          default: null,
        },
      },
    },
  };
}

/** True when the expression resolves (present, any value including null). */
function resolvesExpr(resolved: Document): Document {
  return { $ne: [{ $type: resolved }, 'missing'] };
}

/**
 * Stored values whose text form is `value`: the string itself, plus the
 * number when `value` is the canonical text of a finite number (`500`,
 * `1.5`, not `007` or `1e3`), plus the boolean for `true` / `false`.
 */
export function textCandidates(value: string): unknown[] {
  const out: unknown[] = [value];
  const n = Number(value);
  if (value.trim() !== '' && Number.isFinite(n) && String(n) === value) out.push(n);
  if (value === 'true') out.push(true);
  if (value === 'false') out.push(false);
  return out;
}

/** Native dot-notation path is only safe for a plain single-segment key. */
function isNativeKey(key: string): boolean {
  return key !== '' && !key.includes('.') && !key.startsWith('$');
}

function filterValues(f: MetadataFilter): string[] {
  return f.op === 'in' || f.op === 'not_in' ? (f.values ?? []) : [f.value ?? ''];
}

/** Native clause for a plain key. Arrays never equal a scalar, so they are excluded from positive matches. */
function nativeClause(root: MgJsonRoot, f: MetadataFilter): Document {
  const field = `${root}.${f.key}`;
  const positive = (): Document => ({ [field]: { $in: filterValues(f).flatMap(textCandidates), $not: { $type: 'array' } } });
  switch (f.op) {
    case 'equals':
    case 'in':
      return positive();
    case 'not_equals':
    case 'not_in':
      // $nor of the positive clause also keeps logs without the key; an explicit
      // include_missing: false additionally requires the key to be present.
      return f.include_missing === false ? { [field]: { $exists: true }, $nor: [positive()] } : { $nor: [positive()] };
    case 'exists':
      return { [field]: { $exists: true } };
    case 'not_exists':
      return { [field]: { $exists: false } };
    default:
      return exprClause(root, f);
  }
}

/** `$expr` clause over the resolved value's text (dotted keys, `$` keys, contains). */
function exprClause(root: MgJsonRoot, f: MetadataFilter): Document {
  const resolved = resolvedValueExpr(root, f.key);
  const text = scalarTextExpr(resolved);
  const positive = (): Document =>
    f.op === 'in' || f.op === 'not_in' ? { $in: [text, f.values ?? []] } : { $eq: [text, f.value ?? ''] };
  switch (f.op) {
    case 'equals':
    case 'in':
      return { $expr: positive() };
    case 'not_equals':
    case 'not_in': {
      const negated = { $not: [positive()] };
      return { $expr: f.include_missing === false ? { $and: [resolvesExpr(resolved), negated] } : negated };
    }
    case 'exists':
      return { $expr: resolvesExpr(resolved) };
    case 'not_exists':
      return { $expr: { $not: [resolvesExpr(resolved)] } };
    case 'contains':
      // $regexMatch is false for a null input, so values without text never match.
      return { $expr: { $regexMatch: { input: text, regex: escapeRegex(f.value ?? ''), options: 'i' } } };
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      // Null sorts below every number: it has to be excluded for lt and lte.
      return { $expr: { $let: { vars: { d: numericValueExpr(resolved) }, in: { $and: [{ $ne: ['$$d', null] }, { [`$${f.op}`]: ['$$d', numericFilterBound(f)] }] } } } };
  }
}

/** One filter clause per metadata/attribute filter, for the caller's `$and` list. */
export function compileJsonFilters(filters: MetadataFilter[], root: MgJsonRoot): Document[] {
  rootRef(root);
  // Order comparisons never use the native path or the attribute tokens: those answer equality.
  return filters.map((f) => (isNativeKey(f.key) && !isNumericMetadataFilter(f) ? nativeClause(root, f) : exprClause(root, f)));
}
