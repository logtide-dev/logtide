import { z } from 'zod';
import { MAX_FIELD_LENGTH, MAX_PATTERN_LENGTH, MAX_STEPS } from './limits.js';

export const STEP_TYPES = ['parser', 'grok', 'geoip'] as const;
export const PARSERS = ['nginx', 'apache', 'syslog', 'logfmt', 'odoo', 'json'] as const;

export const stepSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('parser'),
    parser: z.enum(PARSERS),
  }),
  z.object({
    type: z.literal('grok'),
    pattern: z.string().min(1).max(MAX_PATTERN_LENGTH),
    source: z.string().max(MAX_FIELD_LENGTH).optional(),
  }),
  z.object({
    type: z.literal('geoip'),
    field: z.string().min(1).max(MAX_FIELD_LENGTH),
    target: z.string().min(1).max(MAX_FIELD_LENGTH),
    shortCountryNames: z.boolean().optional(),
    hit: z
      .object({
        hostField: z.string().min(1).max(64).optional(),
        roleField: z.string().min(1).max(64).optional(),
      })
      .strict()
      .optional(),
  }),
]);

/** The steps of a pipeline. Counted before any of them is read. */
export const stepsSchema = z
  .array(z.any())
  .max(MAX_STEPS, `A pipeline takes at most ${MAX_STEPS} steps`)
  .pipe(z.array(stepSchema));
