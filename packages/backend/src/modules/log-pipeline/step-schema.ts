import { z } from 'zod';

export const STEP_TYPES = ['parser', 'grok', 'geoip'] as const;
export const PARSERS = ['nginx', 'apache', 'syslog', 'logfmt', 'odoo', 'json'] as const;

export const stepSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('parser'),
    parser: z.enum(PARSERS),
  }),
  z.object({
    type: z.literal('grok'),
    pattern: z.string().min(1),
    source: z.string().optional(),
  }),
  z.object({
    type: z.literal('geoip'),
    field: z.string().min(1),
    target: z.string().min(1),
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
