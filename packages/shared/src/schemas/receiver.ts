import { z } from 'zod';
import { LOG_LEVELS, RECEIVER_ADAPTER_TYPES, RECEIVER_OUTPUTS, SEVERITIES } from '../constants/index.js';

export const receiverAdapterTypeSchema = z.enum(RECEIVER_ADAPTER_TYPES);

const dotPath = z.string().min(1).max(200);

/**
 * Field mapping for the 'generic' receiver adapter (#155).
 * Values are dot-paths into the raw payload (e.g. "error.message").
 */
export const receiverFieldMappingSchema = z
  .object({
    message: dotPath.optional(),
    level: dotPath.optional(),
    service: dotPath.optional(),
    timestamp: dotPath.optional(),
    levelMap: z.record(z.string(), z.enum(LOG_LEVELS)).optional(),
    defaults: z
      .object({
        level: z.enum(LOG_LEVELS).optional(),
        service: z.string().min(1).max(100).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ReceiverFieldMapping = z.infer<typeof receiverFieldMappingSchema>;

/** Where a message of the 'generic' receiver says what about an incident. */
export const receiverIncidentMappingSchema = z
  .object({
    title: dotPath,
    /** The same key updates the same incident. */
    key: dotPath,
    severity: dotPath.optional(),
    severityMap: z
      .record(z.string().max(200), z.enum(SEVERITIES))
      .refine((map) => Object.keys(map).length <= 500, 'severityMap can have at most 500 entries')
      .optional(),
    status: dotPath.optional(),
    /** Values of `status` that close the incident; the usual ones when not given. */
    resolvedValues: z.array(z.string().min(1).max(100)).max(20).optional(),
    entity: dotPath.optional(),
    entityType: z.enum(['ip', 'user', 'host', 'service']).optional(),
    link: dotPath.optional(),
    description: dotPath.optional(),
  })
  .strict();

export type ReceiverIncidentMapping = z.infer<typeof receiverIncidentMappingSchema>;

export const receiverIncidentSettingsSchema = z
  .object({
    output: z.enum(RECEIVER_OUTPUTS),
    /** Off unless asked: the source has told people already. */
    notify: z.boolean().optional(),
    /** 'generic' only: Grafana and Alertmanager have their own template. */
    mapping: receiverIncidentMappingSchema.optional(),
  })
  .strict();

export type ReceiverIncidentSettings = z.infer<typeof receiverIncidentSettingsSchema>;
