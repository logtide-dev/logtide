import { z } from 'zod';
import {
  LOG_LEVELS,
  ORG_ROLES,
  SIGMA_LEVELS,
  SIGMA_STATUSES,
  SEVERITIES,
  INCIDENT_STATUSES,
  ERROR_GROUP_STATUSES,
  EXCEPTION_LANGUAGES,
  API_KEY_TYPES,
} from '../constants/index.js';
import { metadataFiltersSchema } from './metadata-filter.js';

// Schema using constant arrays
export const logLevelSchema = z.enum(LOG_LEVELS);
export const orgRoleSchema = z.enum(ORG_ROLES);
export const sigmaLevelSchema = z.enum(SIGMA_LEVELS);
export const sigmaStatusSchema = z.enum(SIGMA_STATUSES);
export const severitySchema = z.enum(SEVERITIES);
export const incidentStatusSchema = z.enum(INCIDENT_STATUSES);
export const errorGroupStatusSchema = z.enum(ERROR_GROUP_STATUSES);
export const exceptionLanguageSchema = z.enum(EXCEPTION_LANGUAGES);
export const apiKeyTypeSchema = z.enum(API_KEY_TYPES);

/** Some clients (our Kotlin SDK up to 0.10) send null for what a log does not have: the same as leaving it out. */
const absentIfNull = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((value) => value ?? undefined).optional();

export const logSchema = z.object({
  time: z
    .string()
    .datetime()
    .or(z.date())
    .default(() => new Date().toISOString()),
  service: z.string().min(1).max(100),
  level: logLevelSchema,
  message: z.string().min(1),
  metadata: absentIfNull(z.record(z.string(), z.unknown())),
  trace_id: absentIfNull(z.string()),
  span_id: absentIfNull(z.string().regex(/^[a-f0-9]{16}$/i)),
  session_id: absentIfNull(z.string().guid()),
  // top-level host name as sent by the SDKs; the ingestion service folds it into metadata.hostname
  hostname: absentIfNull(z.string().min(1).max(255)),
});

export const ingestRequestSchema = z.object({
  logs: z.array(logSchema).min(1).max(1000),
});

export const alertRuleSchema = z.object({
  name: z.string().min(1).max(200),
  enabled: z.boolean().default(true),
  service: z.string().max(100).optional(),
  level: z.array(logLevelSchema),
  threshold: z.number().int().positive(),
  time_window: z.number().int().positive(),
  email_recipients: z.array(z.string().email()).max(50),
  webhook_url: z.string().url().optional(),
  metadata_filters: metadataFiltersSchema,
});

// Re-export types from constants (for backward compatibility)
export type { LogLevel, OrgRole } from '../constants/log-constants.js';
export type { SigmaLevel, SigmaStatus } from '../constants/sigma-constants.js';
export type { Severity, IncidentStatus } from '../constants/siem-constants.js';
export type { ExceptionLanguage, ErrorGroupStatus } from '../constants/exception-constants.js';
export type { ApiKeyType } from '../constants/log-constants.js';

// Schema-inferred types
export type LogInput = z.infer<typeof logSchema>;
export type IngestRequest = z.infer<typeof ingestRequestSchema>;
export type AlertRuleInput = z.infer<typeof alertRuleSchema>;

export * from './metadata-filter.js';
export * from './webhook-events.js';
export * from './receiver.js';

export * from './sigma-exception.js';
export * from './saved-search.js';
