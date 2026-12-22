/**
 * OTLP Transformer
 *
 * Transforms OpenTelemetry LogRecord messages to LogTide format.
 *
 * @see https://opentelemetry.io/docs/specs/otel/logs/data-model/
 */

import { MAX_JSON_DEPTH } from '@logtide/reservoir';
import { mapSeverityToLevel, type LogTideLevel } from './severity-mapper.js';

// ============================================================================
// OTLP Type Definitions (based on OpenTelemetry proto)
// ============================================================================

/**
 * OTLP AnyValue - can be string, bool, int, double, array, or kvlist
 */
export interface OtlpAnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number; // int64 as string in JSON
  doubleValue?: number;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: { values?: OtlpKeyValue[] };
  bytesValue?: string; // base64 encoded
}

/**
 * OTLP KeyValue - attribute key-value pair
 */
export interface OtlpKeyValue {
  key: string;
  value?: OtlpAnyValue;
}

/**
 * OTLP Resource - represents the entity producing telemetry
 */
export interface OtlpResource {
  attributes?: OtlpKeyValue[];
  droppedAttributesCount?: number;
}

/**
 * OTLP InstrumentationScope - describes the instrumentation library
 */
export interface OtlpInstrumentationScope {
  name?: string;
  version?: string;
  attributes?: OtlpKeyValue[];
}

/**
 * OTLP LogRecord - individual log entry
 */
export interface OtlpLogRecord {
  timeUnixNano?: string | bigint;
  observedTimeUnixNano?: string | bigint;
  severityNumber?: number;
  severityText?: string;
  body?: OtlpAnyValue;
  attributes?: OtlpKeyValue[];
  droppedAttributesCount?: number;
  flags?: number;
  traceId?: string; // hex-encoded 16 bytes (32 chars)
  spanId?: string; // hex-encoded 8 bytes (16 chars)
}

/**
 * OTLP ScopeLogs - logs from a single instrumentation scope
 */
export interface OtlpScopeLogs {
  scope?: OtlpInstrumentationScope;
  logRecords?: OtlpLogRecord[];
  schemaUrl?: string;
}

/**
 * OTLP ResourceLogs - logs from a single resource
 */
export interface OtlpResourceLogs {
  resource?: OtlpResource;
  scopeLogs?: OtlpScopeLogs[];
  schemaUrl?: string;
}

/**
 * OTLP ExportLogsServiceRequest - top-level request message
 */
export interface OtlpExportLogsRequest {
  resourceLogs?: OtlpResourceLogs[];
}

// ============================================================================
// LogTide Output Types
// ============================================================================

/**
 * Transformed log ready for LogTide ingestion
 */
export interface TransformedLog {
  time: string; // ISO 8601 timestamp
  service: string;
  level: LogTideLevel;
  message: string;
  metadata?: Record<string, unknown>;
  trace_id?: string; // Any string format (OTLP uses 32 hex chars)
  span_id?: string; // 16 hex chars
}

// ============================================================================
// Transformation Functions
// ============================================================================

/**
 * Transform OTLP ExportLogsRequest to LogTide format.
 *
 * @param request - OTLP export request
 * @returns Array of transformed logs
 */
export function transformOtlpToLogTide(
  request: OtlpExportLogsRequest
): TransformedLog[] {
  const logs: TransformedLog[] = [];

  for (const resourceLog of request.resourceLogs ?? []) {
    const serviceName = extractServiceName(resourceLog.resource?.attributes);
    const resourceAttrs = attributesToRecord(resourceLog.resource?.attributes);

    for (const scopeLog of resourceLog.scopeLogs ?? []) {
      const scopeMetadata = scopeLog.scope
        ? {
            'otel.scope.name': scopeLog.scope.name,
            'otel.scope.version': scopeLog.scope.version,
          }
        : {};

      for (const logRecord of scopeLog.logRecords ?? []) {
        const transformed = transformLogRecord(
          logRecord,
          serviceName,
          scopeMetadata,
          resourceAttrs
        );
        logs.push(transformed);
      }
    }
  }

  return logs;
}

/**
 * Transform a single OTLP LogRecord to LogTide format.
 *
 * Metadata assembly order:
 *   1. scope keys  (otel.scope.name / otel.scope.version) - flat
 *   2. log record attributes                              - flat
 *   3. severity fields                                    - flat
 *   4. otel.body (structured bodies only)                - flat key
 *   5. resource attrs under 'resource'                   - always wins
 *
 * Step 5 intentionally overwrites any log attribute also named 'resource'.
 * That edge case is spec-sanctioned: the namespaced resource object must
 * always be reachable at metadata.resource regardless of log attr names.
 *
 * For callers that pre-assemble baseMetadata (e.g. tests), pass an empty
 * resourceAttrs and embed resource data directly in baseMetadata.
 */
export function transformLogRecord(
  record: OtlpLogRecord,
  serviceName: string,
  baseMetadata: Record<string, unknown>,
  resourceAttrs: Record<string, unknown> = {}
): TransformedLog {
  const logMetadata = attributesToRecord(record.attributes);
  // hostname is how LogTide ties a log to its host (Metrics host page, host:
  // search). OTLP carries the host in the resource; an explicit attribute wins.
  const resourceHost = resourceAttrs['host.name'];
  const hostname =
    typeof resourceHost === 'string' && resourceHost && baseMetadata.hostname === undefined && logMetadata.hostname === undefined
      ? resourceHost
      : undefined;

  // Decode structured body to preserve original structure alongside message.
  // String/int/double/bool bodies use message only (no otel.body noise).
  const structuredBody = extractStructuredBody(record.body);

  return {
    time: nanosToIso(record.timeUnixNano ?? record.observedTimeUnixNano),
    service: serviceName,
    level: mapSeverityToLevel(boundedNumber(record.severityNumber), record.severityText),
    message: extractMessage(record.body),
    metadata: {
      ...(hostname !== undefined && { hostname }),
      ...baseMetadata,
      ...logMetadata,
      // Preserve original severity for debugging
      ...(boundedNumber(record.severityNumber) !== undefined && {
        'otel.severity_number': record.severityNumber,
      }),
      ...(record.severityText && {
        'otel.severity_text': record.severityText,
      }),
      // Structured body preserved as decoded value (absent for simple types)
      ...(structuredBody !== undefined && { 'otel.body': structuredBody }),
      // Resource attrs namespaced last so metadata.resource is always the
      // resource attrs object even if a log attr was named 'resource'.
      ...(Object.keys(resourceAttrs).length > 0 && { resource: resourceAttrs }),
    },
    trace_id: normalizeTraceId(record.traceId),
    span_id: boundedId(record.spanId) || undefined,
  };
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Sanitize string for PostgreSQL TEXT columns.
 * PostgreSQL cannot store null bytes (\x00) in TEXT columns.
 */
export function sanitizeForPostgres(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x00/g, '');
}

/**
 * Maximum stored length for an OTLP service name. Service names are short
 * identifiers; anything longer is almost certainly abuse or a bug.
 */
export const MAX_SERVICE_NAME_LENGTH = 255;

/**
 * Defense-in-depth sanitization for OTLP service.name before it is stored and
 * later rendered (dashboards, service map). Strips control characters (C0, DEL,
 * C1) including null bytes, and caps the length. It deliberately does NOT strip
 * otherwise legitimate characters (such as < > " '): those are neutralized by
 * output-encoding at each sink, and stripping them here would corrupt the value
 * for the JSON API and other consumers. Returns 'unknown' if nothing usable
 * remains.
 */
export function sanitizeServiceName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, MAX_SERVICE_NAME_LENGTH);
  return cleaned.trim().length > 0 ? cleaned : 'unknown';
}

/**
 * Extract service name from resource attributes.
 * Falls back to 'unknown' if not found.
 */
export function extractServiceName(attributes?: OtlpKeyValue[]): string {
  if (!attributes) return 'unknown';

  const serviceAttr = attributes.find((attr) => attr.key === 'service.name');
  if (serviceAttr?.value?.stringValue) {
    return sanitizeServiceName(serviceAttr.value.stringValue);
  }

  return 'unknown';
}

/** A 64-bit integer or a double written out takes about 20 characters. */
export const MAX_NUMBER_LENGTH = 32;
/** Trace and span ids are 32 and 16 hex characters. */
export const MAX_ID_LENGTH = 64;
/** Names of spans, events and metrics, and attribute keys. */
export const MAX_NAME_LENGTH = 1024;

/** A number field as it came, unless it is text too long to be a number. */
export function boundedNumber<T>(value: T): T | undefined {
  return typeof value === 'string' && value.length > MAX_NUMBER_LENGTH ? undefined : value;
}

export function boundedId<T>(id: T): T | undefined {
  return typeof id === 'string' && id.length > MAX_ID_LENGTH ? undefined : id;
}

export function boundedName(name: string): string {
  return name.length > MAX_NAME_LENGTH ? name.slice(0, MAX_NAME_LENGTH) : name;
}

/**
 * Nanoseconds as a bigint. The OTLP/JSON mapping writes 64-bit integers as
 * strings, but some senders write a JSON number (Proxmox VE does) or a number
 * in exponent form, so both are accepted. Throws when it is not a number.
 */
export function toNanos(nanos: string | bigint | number): bigint {
  if (typeof nanos === 'bigint') return nanos;
  // Before BigInt, whose cost grows faster than the length of the text.
  if (typeof nanos === 'string' && nanos.length > MAX_NUMBER_LENGTH) throw new Error('not a timestamp');
  if (typeof nanos === 'string') {
    try {
      return BigInt(nanos);
    } catch {
      // Not a plain integer string ("1.7e+18"): read it as a number below.
    }
  }
  const value = Number(nanos);
  if (!Number.isFinite(value)) throw new Error('not a timestamp');
  // A current timestamp in nanoseconds is past 2^53: a JSON number is off by up to
  // 128 ns, which can fall just below a whole millisecond. Round to the microsecond.
  if (value > Number.MAX_SAFE_INTEGER) return BigInt(Math.round(value / 1000)) * 1000n;
  return BigInt(Math.trunc(value));
}

/**
 * Convert nanoseconds timestamp to ISO 8601 string.
 *
 * @param nanos - Timestamp in nanoseconds (string, bigint or number)
 * @returns ISO 8601 string
 */
export function nanosToIso(nanos?: string | bigint | number): string {
  if (!nanos) {
    return new Date().toISOString();
  }

  try {
    const ns = toNanos(nanos);
    const ms = Number(ns / 1000000n);
    return new Date(ms).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

/**
 * Normalize OTLP trace_id.
 * Returns the trace_id as-is if valid, undefined otherwise.
 * OTLP trace_id is typically 16 bytes = 32 hex chars.
 *
 * @param traceId - Trace ID string
 * @returns Trace ID string or undefined if invalid/empty
 */
export function normalizeTraceId(traceId?: string): string | undefined {
  if (!traceId || !boundedId(traceId)) {
    return undefined;
  }

  // Check if all zeros (invalid trace_id per OTLP spec)
  if (/^0+$/.test(traceId)) {
    return undefined;
  }

  return traceId;
}

/**
 * Extract message from OTLP body.
 * Body can be string, structured data, or missing.
 */
export function extractMessage(body?: OtlpAnyValue): string {
  if (!body) {
    return '';
  }

  // String value (most common)
  if (body.stringValue !== undefined) {
    return sanitizeForPostgres(body.stringValue);
  }

  // Integer value
  if (body.intValue !== undefined) {
    return String(body.intValue);
  }

  // Double value
  if (body.doubleValue !== undefined) {
    return String(body.doubleValue);
  }

  // Boolean value
  if (body.boolValue !== undefined) {
    return String(body.boolValue);
  }

  // Array value - stringify
  if (body.arrayValue?.values) {
    // Lists and objects in the list as JSON, not as JSON text: that would escape
    // the inner levels again at each one, and 30 of them make a gigabyte.
    return JSON.stringify(
      body.arrayValue.values.map((item) => (item?.arrayValue || item?.kvlistValue ? anyValueToJs(item) : extractMessage(item)))
    );
  }

  // KVList value - stringify as object
  if (body.kvlistValue?.values) {
    const obj: Record<string, unknown> = {};
    for (const kv of body.kvlistValue.values) {
      obj[kv.key] = anyValueToJs(kv.value);
    }
    return JSON.stringify(obj);
  }

  // Bytes value - return base64
  if (body.bytesValue !== undefined) {
    return `[bytes: ${body.bytesValue}]`;
  }

  return '';
}

/**
 * Decode a structured OTLP body value to a plain JS value.
 *
 * Returns the decoded value only for arrayValue and kvlistValue bodies.
 * Returns undefined for all other body types so callers can skip adding
 * 'otel.body' to metadata when the body is a simple scalar.
 */
export function extractStructuredBody(
  body?: OtlpAnyValue
): unknown[] | Record<string, unknown> | undefined {
  if (!body) return undefined;

  if (body.arrayValue?.values) {
    return body.arrayValue.values.map((item) => anyValueToJs(item));
  }

  if (body.kvlistValue?.values) {
    const obj: Record<string, unknown> = {};
    for (const kv of body.kvlistValue.values) {
      obj[kv.key] = anyValueToJs(kv.value);
    }
    return obj;
  }

  return undefined;
}

/**
 * Convert OTLP KeyValue array to Record<string, unknown>.
 */
export function attributesToRecord(
  attributes?: OtlpKeyValue[]
): Record<string, unknown> {
  if (!attributes || typeof attributes !== 'object') return {};

  const result: Record<string, unknown> = {};
  if (!Array.isArray(attributes)) {
    // logtide-php <= 0.8.2 sends event attributes as a plain { key: value } object.
    for (const [key, value] of Object.entries(attributes as Record<string, unknown>)) {
      result[boundedName(key)] = typeof value === 'string' ? sanitizeForPostgres(value) : value;
    }
    return result;
  }
  for (const attr of attributes) {
    if (!attr || typeof attr.key !== 'string') continue;
    result[boundedName(attr.key)] = anyValueToJs(attr.value);
  }
  return result;
}

/**
 * JSON clients that name fields in snake_case (logtide-dotnet <= 0.9.4) send
 * `string_value` and friends: give them the OTLP/JSON names.
 */
function withCamelCaseKeys(value: OtlpAnyValue): OtlpAnyValue {
  const raw = value as Record<string, unknown>;
  for (const key in raw) {
    if (!key.includes('_')) return value;
    return {
      stringValue: raw.string_value ?? undefined,
      boolValue: raw.bool_value ?? undefined,
      intValue: raw.int_value ?? undefined,
      doubleValue: raw.double_value ?? undefined,
      arrayValue: raw.array_value ?? undefined,
      kvlistValue: raw.kvlist_value ?? undefined,
      bytesValue: raw.bytes_value ?? undefined,
    } as OtlpAnyValue;
  }
  return value;
}

/**
 * Convert OTLP AnyValue to JavaScript value. What is nested over the limit of
 * the storage is cut just past it: enough for the record to be refused for it,
 * alone, and not so deep that this overflows the stack for the whole request.
 */
export function anyValueToJs(input?: OtlpAnyValue, depth = 0): unknown {
  if (!input || depth > MAX_JSON_DEPTH) return null;
  const value = withCamelCaseKeys(input);

  if (value.stringValue !== undefined) return sanitizeForPostgres(value.stringValue);
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.intValue !== undefined) {
    // int64 may be string in JSON. Values outside the safe-integer range
    // lose precision when converted to Number, so keep them as strings so
    // downstream consumers (metadata) still see the exact value.
    if (typeof value.intValue === 'string') {
      if (value.intValue.length > MAX_NUMBER_LENGTH) return value.intValue;
      const n = Number(value.intValue);
      return Number.isSafeInteger(n) ? n : value.intValue;
    }
    return value.intValue;
  }
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.bytesValue !== undefined) return value.bytesValue;

  if (value.arrayValue?.values) {
    return value.arrayValue.values.map((item) => anyValueToJs(item, depth + 1));
  }

  if (value.kvlistValue?.values) {
    const obj: Record<string, unknown> = {};
    for (const kv of value.kvlistValue.values) {
      obj[kv.key] = anyValueToJs(kv.value, depth + 1);
    }
    return obj;
  }

  return null;
}
