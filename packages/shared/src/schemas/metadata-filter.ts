import { z } from 'zod';

/** Raw list of operator string literals. Use when you need the values at runtime (e.g. rendering a dropdown). */
export const METADATA_FILTER_OPS = [
  'equals', 'not_equals', 'in', 'not_in', 'exists', 'not_exists', 'contains',
  'gt', 'gte', 'lt', 'lte',
] as const;

/** Numeric comparison operators. They match only values that are numbers or plain decimal strings. */
export const NUMERIC_FILTER_OPS = ['gt', 'gte', 'lt', 'lte'] as const;
export type NumericFilterOp = (typeof NUMERIC_FILTER_OPS)[number];

/** A comparison of a numeric field with a fixed value, e.g. a duration in milliseconds. */
export interface NumericComparison {
  op: NumericFilterOp;
  value: number;
}

/**
 * Plain decimal numbers, as typed in a filter or stored as a string: optional
 * minus, digits, optional fraction and exponent. No spaces, hex, plus sign,
 * Infinity or NaN. Every storage engine applies this same pattern.
 */
export const DECIMAL_NUMBER_PATTERN = '^-?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]+)?$';
const DECIMAL_NUMBER = new RegExp(DECIMAL_NUMBER_PATTERN);

/** The number written in `text`, or null when it is not a plain finite decimal. */
export function parseDecimalNumber(text: string): number | null {
  if (!DECIMAL_NUMBER.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

export function isNumericFilterOp(op: string): op is NumericFilterOp {
  return (NUMERIC_FILTER_OPS as readonly string[]).includes(op);
}

/** Zod enum for operators. Use when composing other Zod schemas that reference the op. */
export const metadataFilterOpSchema = z.enum(METADATA_FILTER_OPS);

const NEGATIVE_OPS = new Set(['not_equals', 'not_in', 'not_exists']);

export const metadataFilterSchema = z
  .object({
    key: z.string().min(1).max(200),
    op: metadataFilterOpSchema,
    value: z.string().max(1000).optional(),
    values: z.array(z.string().max(1000)).min(1).max(50).optional(),
    include_missing: z.boolean().optional(),
  })
  .superRefine((f, ctx) => {
    if (f.op === 'equals' || f.op === 'not_equals' || f.op === 'contains') {
      if (f.value === undefined) {
        ctx.addIssue({ code: 'custom', path: ['value'], message: `op ${f.op} requires value` });
      }
    }
    if (isNumericFilterOp(f.op)) {
      if (f.value === undefined || parseDecimalNumber(f.value) === null) {
        ctx.addIssue({ code: 'custom', path: ['value'], message: `op ${f.op} requires a number` });
      }
      if (f.values !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['values'], message: `op ${f.op} does not accept values` });
      }
      if (f.include_missing) {
        ctx.addIssue({ code: 'custom', path: ['include_missing'], message: `op ${f.op} never matches a missing value` });
      }
    }
    if (f.op === 'in' || f.op === 'not_in') {
      if (!f.values || f.values.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['values'], message: `op ${f.op} requires non-empty values` });
      }
    }
    // Reject value on ops that do not use it
    if ((f.op === 'exists' || f.op === 'not_exists' || f.op === 'in' || f.op === 'not_in') && f.value !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `op ${f.op} does not accept value` });
    }
    // Reject values on ops that do not use it
    if ((f.op === 'exists' || f.op === 'not_exists' || f.op === 'equals' || f.op === 'not_equals' || f.op === 'contains') && f.values !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['values'], message: `op ${f.op} does not accept values` });
    }
  })
  .transform((f) => ({
    ...f,
    include_missing: f.include_missing ?? NEGATIVE_OPS.has(f.op),
  }));

/** Array of filters passed to query endpoints. Use this schema to validate the full filter list. */
export const metadataFiltersSchema = z.array(metadataFilterSchema).max(10).default([]);

export type MetadataFilterOp = z.infer<typeof metadataFilterOpSchema>;
export type MetadataFilter = z.output<typeof metadataFilterSchema>;
export type MetadataFilterInput = z.input<typeof metadataFilterSchema>;
