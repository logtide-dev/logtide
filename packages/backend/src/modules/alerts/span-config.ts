import { z } from 'zod';
import {
  METRIC_ALERT_CONDITIONS,
  METRIC_ALERT_MAX_EVALUATIONS,
  METRIC_ALERT_MIN_EVALUATIONS,
  METRIC_ALERT_WINDOWS,
  SEVERITIES,
  SPAN_ALERT_DEFAULT_MIN_SPANS,
  SPAN_ALERT_MAX_MIN_SPANS,
  SPAN_ALERT_MEASURES,
  SPAN_KINDS,
  SPAN_STATUS_CODES,
} from '@logtide/shared';
import { parseAttrFilters } from '../traces/attr-filters.js';
import { parseGroupByParams } from '../traces/span-params.js';

const MAX_SERVICES = 100;
const MAX_OPERATION_LENGTH = 500;
const MAX_ATTR_LENGTH = 4096;

const filtersSchema = z
  .object({
    service: z.array(z.string().min(1).max(MAX_OPERATION_LENGTH)).max(MAX_SERVICES).optional(),
    operation: z.string().min(1).max(MAX_OPERATION_LENGTH).optional(),
    kind: z.array(z.enum(SPAN_KINDS)).max(SPAN_KINDS.length).optional(),
    status: z.array(z.enum(SPAN_STATUS_CODES)).max(SPAN_STATUS_CODES.length).optional(),
    attr: z.string().max(MAX_ATTR_LENGTH).optional(),
    minDurationMs: z.number().finite().min(0).optional(),
    maxDurationMs: z.number().finite().min(0).optional(),
  })
  .strict();

/**
 * Zod shape of a span alert rule definition (`alert_rules.span_config`). It
 * rejects what the evaluation could not run: group-by values the span
 * analytics refuse, attribute filters the trace list parser refuses (reserved
 * built-in keys, free text, grammar errors, with `position` in the issue
 * params), a minimum duration above the maximum and thresholds outside the
 * range of the measure (error rate is percent 0 to 100, everything else is
 * not negative).
 */
export const spanAlertConfigSchema = z
  .object({
    measure: z.enum(SPAN_ALERT_MEASURES as unknown as [string, ...string[]]),
    filters: filtersSchema.default({}),
    groupBy: z.array(z.string()).default([]),
    condition: z.enum(METRIC_ALERT_CONDITIONS as unknown as [string, ...string[]]),
    threshold: z.number().finite(),
    window: z.enum(METRIC_ALERT_WINDOWS as unknown as [string, ...string[]]),
    forEvaluations: z.number().int().min(METRIC_ALERT_MIN_EVALUATIONS).max(METRIC_ALERT_MAX_EVALUATIONS),
    severity: z.enum(SEVERITIES).default('high'),
    minSpans: z.number().int().min(1).max(SPAN_ALERT_MAX_MIN_SPANS).default(SPAN_ALERT_DEFAULT_MIN_SPANS),
  })
  .strict()
  .superRefine((config, ctx) => {
    const grouping = parseGroupByParams(config.groupBy);
    if (!grouping.ok) {
      ctx.addIssue({ code: 'custom', path: ['groupBy'], message: grouping.error });
    }

    const attr = parseAttrFilters(config.filters.attr);
    if (!attr.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['filters', 'attr'],
        message: attr.error,
        params: { position: attr.position },
      });
    }

    const { minDurationMs, maxDurationMs } = config.filters;
    if (minDurationMs !== undefined && maxDurationMs !== undefined && minDurationMs > maxDurationMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['filters', 'minDurationMs'],
        message: 'The minimum duration cannot be above the maximum duration',
      });
    }

    if (config.measure === 'errorRate') {
      if (config.threshold < 0 || config.threshold > 100) {
        ctx.addIssue({
          code: 'custom',
          path: ['threshold'],
          message: 'An error rate threshold is a percentage from 0 to 100',
        });
      }
    } else if (config.threshold < 0) {
      ctx.addIssue({ code: 'custom', path: ['threshold'], message: 'The threshold cannot be negative' });
    }
  });

export type SpanAlertConfigInput = z.infer<typeof spanAlertConfigSchema>;
