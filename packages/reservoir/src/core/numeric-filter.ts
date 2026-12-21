// Numeric comparison helpers shared by the engines and the reference engine.
// A stored value takes part when it is a JSON number, or a string matching
// DECIMAL_NUMBER_PATTERN that parses to a finite double; everything else
// never matches.

import { isNumericFilterOp, parseDecimalNumber } from '@logtide/shared';
import type { MetadataFilter, NumericComparison } from './types.js';

export type NumericOp = NumericComparison['op'];

/** True for the filters the numeric compilers answer (gt, gte, lt, lte). */
export function isNumericMetadataFilter(f: Pick<MetadataFilter, 'op'>): boolean {
  return isNumericFilterOp(f.op);
}

/** The bound of a numeric filter; a RangeError when its value is not a plain finite decimal number. */
export function numericFilterBound(f: MetadataFilter): number {
  const bound = typeof f.value === 'string' ? parseDecimalNumber(f.value) : null;
  if (bound === null) throw new RangeError(`Filter on ${JSON.stringify(f.key)}: ${f.op} needs a plain decimal number (got ${JSON.stringify(f.value)})`);
  return bound;
}

/** `actual <op> bound`. */
export function compareNumber(op: NumericOp, actual: number, bound: number): boolean {
  switch (op) {
    case 'gt': return actual > bound;
    case 'gte': return actual >= bound;
    case 'lt': return actual < bound;
    case 'lte': return actual <= bound;
  }
}

/** The double a stored value stands for, or null when it is not numeric. */
export function storedNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return parseDecimalNumber(value);
  return null;
}

/** The comparisons of a list: each a known operator with a finite number; a RangeError otherwise. */
export function checkComparisons(list: unknown, name: string): NumericComparison[] | undefined {
  if (list === undefined) return undefined;
  if (!Array.isArray(list)) throw new RangeError(`${name} must be a list of comparisons`);
  const out = list.map((c: unknown) => {
    const { op, value } = (typeof c === 'object' && c !== null ? c : {}) as { op?: unknown; value?: unknown };
    if (typeof op !== 'string' || !isNumericFilterOp(op) || typeof value !== 'number' || !Number.isFinite(value)) {
      throw new RangeError(`${name} must hold comparisons of gt, gte, lt or lte with a finite number`);
    }
    return { op, value };
  });
  return out.length === 0 ? undefined : out;
}

/** Whether `actual` satisfies every comparison (true for none). */
export function satisfiesComparisons(actual: number, comparisons: NumericComparison[] | undefined): boolean {
  return (comparisons ?? []).every((c) => compareNumber(c.op, actual, c.value));
}
