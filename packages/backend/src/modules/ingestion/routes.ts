import type { FastifyPluginAsync } from 'fastify';
import { ingestRequestSchema, logSchema, type LogInput } from '@logtide/shared';
import { takingTurns } from '../../utils/turns.js';
import { assertParseable, needsCounting } from '../../utils/json-bounds.js';
import { boundBodies } from '../otlp/bound.js';
import { exportCost } from '../otlp/memory-budget.js';
import { ingestionService, type IngestRejection } from './service.js';
import { config } from '../../config/index.js';
import { requireFullAccess } from '../auth/guards.js';
import { INGEST_BODY_BYTES } from '../../utils/input-limits.js';

const MAX_LINE_BYTES = 1_000_000; // 1MB per NDJSON line

/**
 * Logs one request may carry. Common shippers send far fewer: their batches are
 * a few MB, so tens of thousands of short lines at the very most.
 */
export const MAX_LOGS_PER_REQUEST = 100_000;
/** The `{"logs": [...]}` form, as the shared schema has it. */
const MAX_BATCH_LOGS = 1000;
/** Rejected logs listed one by one in an answer; the others are only counted. */
const MAX_LISTED_INVALID = 100;
/** A request whose first this many logs are all invalid is not read further. */
const INVALID_BEFORE_GIVING_UP = 10_000;
const tooManyLogs = () =>
  Object.assign(
    new Error(
      `A request takes at most ${MAX_LOGS_PER_REQUEST} logs. Send them in smaller batches: ` +
        'in Vector set batch.max_events, in Fluent Bit lower the chunk size or flush more often.'
    ),
    { statusCode: 413 }
  );

function* linesOf(text: string): Generator<string> {
  for (let from = 0; from < text.length; ) {
    let to = text.indexOf('\n', from);
    if (to < 0) to = text.length;
    yield text.slice(from, to);
    from = to + 1;
  }
}

// Parse NDJSON body into array of log objects
const parseNdjson = async (body: string): Promise<object[]> => {
  const logs: object[] = [];
  const turn = takingTurns();
  let seen = 0;
  for (const line of linesOf(body)) {
    // A line can be a megabyte: the clock is looked at after each long one.
    if (++seen % 64 === 0 || line.length > 10_000) await turn();
    if (!line.trim()) continue;
    if (logs.length >= MAX_LOGS_PER_REQUEST) throw tooManyLogs();
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      throw Object.assign(
        new Error(`NDJSON line ${logs.length + 1} exceeds maximum size of ${MAX_LINE_BYTES} bytes`),
        { statusCode: 400 }
      );
    }
    logs.push(JSON.parse(line));
  }
  return logs;
};

/** More than one line, and each of them the start of an object. */
const looksLikeNdjson = async (body: string): Promise<boolean> => {
  const turn = takingTurns();
  let seen = 0;
  let objects = 0;
  for (const line of linesOf(body)) {
    if (++seen % 1024 === 0) await turn();
    const start = line.trimStart();
    if (!start) continue;
    if (!start.startsWith('{')) return false;
    objects++;
  }
  return objects > 1;
};

// Detect if this is a systemd-journald formatted log. Fluent Bit forwards
// journald entries using the uppercase MESSAGE/PRIORITY field names (often with
// no other identifiers), so those are treated as journald signals by design.
const isJournaldFormat = (data: any): boolean => {
  return data._SYSTEMD_UNIT || data._COMM || data._EXE ||
         data.SYSLOG_IDENTIFIER || data.MESSAGE !== undefined ||
         data.PRIORITY !== undefined || data._HOSTNAME;
};

// Extract service name from journald fields
const extractJournaldService = (data: any): string => {
  if (data.SYSLOG_IDENTIFIER) return data.SYSLOG_IDENTIFIER;
  if (data._SYSTEMD_UNIT) {
    return data._SYSTEMD_UNIT.replace(/\.service$/, '');
  }
  if (data._COMM) return data._COMM;
  if (data._EXE) {
    const parts = data._EXE.split('/');
    return parts[parts.length - 1];
  }
  return 'unknown';
};

// Extract message from journald format
const extractJournaldMessage = (data: any): string => {
  if (data.MESSAGE) return data.MESSAGE;
  if (data.message) return data.message;
  if (data.log) return data.log;
  return '';
};

// Convert syslog PRIORITY (0-7) to LogTide level
const priorityToLevel = (priority: number | string): string => {
  const p = typeof priority === 'string' ? parseInt(priority, 10) : priority;
  if (p <= 2) return 'critical';
  if (p === 3) return 'error';
  if (p === 4) return 'warn';
  if (p <= 6) return 'info';
  return 'debug';
};

// Extract hostname from various log formats
export const extractHostname = (data: any): string | undefined => {
  // Direct hostname field (most explicit)
  if (data.hostname) return data.hostname;
  // Journald format
  if (data._HOSTNAME) return data._HOSTNAME;
  // Syslog/Fluent Bit format
  if (data.host) return data.host;
  // Kubernetes metadata
  if (data.kubernetes?.host) return data.kubernetes.host;
  // Nested metadata
  if (data.metadata?.hostname) return data.metadata.hostname;
  if (data.metadata?.host) return data.metadata.host;
  return undefined;
};

// Extract journald metadata fields
const extractJournaldMetadata = (data: any): Record<string, unknown> => {
  const metadata: Record<string, unknown> = {};
  const journaldFields = [
    '_HOSTNAME', '_MACHINE_ID', '_BOOT_ID', '_PID', '_UID', '_GID',
    '_COMM', '_EXE', '_CMDLINE', '_SYSTEMD_CGROUP', '_SYSTEMD_UNIT',
    '_SYSTEMD_SLICE', '_SYSTEMD_USER_UNIT', '_STREAM_ID', '_TRANSPORT',
    'SYSLOG_FACILITY', 'SYSLOG_IDENTIFIER', 'SYSLOG_PID',
    '_SELINUX_CONTEXT', '_RUNTIME_SCOPE'
  ];
  for (const field of journaldFields) {
    if (data[field] !== undefined) {
      metadata[field] = data[field];
    }
  }
  return metadata;
};

// Extract timestamp from journald fields (microseconds epoch)
const extractJournaldTimestamp = (data: any): string | null => {
  const realtimeTs = data.__REALTIME_TIMESTAMP || data._SOURCE_REALTIME_TIMESTAMP;
  if (realtimeTs) {
    try {
      const microseconds = typeof realtimeTs === 'string' ? parseInt(realtimeTs, 10) : realtimeTs;
      const milliseconds = Math.floor(microseconds / 1000);
      return new Date(milliseconds).toISOString();
    } catch {
      // Invalid timestamp
    }
  }
  return null;
};

// Normalize log level from various formats
const normalizeLevel = (level: any): string => {
  if (level === null || level === undefined || level === '' || typeof level === 'boolean') {
    return 'info';
  }
  // Treat as numeric only for real numbers or clean numeric strings. A bare
  // Number() coercion would turn whitespace into 0, and accept "1e3"/"0x10"/
  // "Infinity", misclassifying odd strings as numeric severities.
  if (typeof level === 'number' || (typeof level === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(level))) {
    const numLevel = Number(level);
    if (numLevel >= 60) return 'critical';
    if (numLevel >= 50) return 'error';
    if (numLevel >= 40) return 'warn';
    if (numLevel >= 30) return 'info';
    return 'debug';
  }

  if (typeof level === 'string') {
    const lowerLevel = level.toLowerCase().trim();
    switch (lowerLevel) {
      case 'emergency': case 'emerg': case 'alert': case 'crit': case 'critical': case 'fatal':
        return 'critical';
      case 'error': case 'err':
        return 'error';
      case 'warning': case 'warn':
        return 'warn';
      case 'notice': case 'info': case 'information':
        return 'info';
      case 'debug': case 'trace': case 'verbose':
        return 'debug';
      default:
        if (['debug', 'info', 'warn', 'error', 'critical'].includes(lowerLevel)) {
          return lowerLevel;
        }
        return 'info';
    }
  }
  return 'info';
};

/**
 * The trace, span and session a log belongs to, as the batch route takes them.
 * There an id with another form refuses the request. Here it never did
 * (Fluent Bit and the like forward what they find), so it is kept, readable, in
 * the metadata, and the log goes in.
 */
const correlationOf = (logData: any): { ids: Record<string, string>; metadata: Record<string, unknown> } => {
  const ids: Record<string, string> = {};
  const metadata: Record<string, unknown> = {};
  for (const field of ['trace_id', 'span_id', 'session_id'] as const) {
    const value = logData[field];
    if (value === undefined || value === null || value === '') continue;
    if (logSchema.shape[field].safeParse(value).success) ids[field] = value;
    else metadata[field] = value;
  }
  return { ids, metadata };
};

// Normalize raw log data from Fluent Bit to LogTide format
const normalizeLogData = (logData: any) => {
  const correlation = correlationOf(logData);
  if (isJournaldFormat(logData)) {
    const journaldMetadata = extractJournaldMetadata(logData);
    const level = logData.PRIORITY !== undefined
      ? priorityToLevel(logData.PRIORITY)
      : normalizeLevel(logData.level);
    const journaldTime = extractJournaldTimestamp(logData);
    const time = journaldTime
      || logData.time
      || (logData.date ? new Date(logData.date * 1000).toISOString() : new Date().toISOString());
    const hostname = extractHostname(logData);

    return {
      time,
      service: logData.service || extractJournaldService(logData),
      level,
      message: extractJournaldMessage(logData),
      ...correlation.ids,
      metadata: {
        ...correlation.metadata,
        ...logData.metadata,
        ...journaldMetadata,
        ...(hostname && { hostname }),
        container_id: logData.container_id,
        container_short_id: logData.container_short_id,
        source: 'journald',
      },
    };
  }

  // Standard Fluent Bit format
  // Extract service from various sources (top-level or nested kubernetes metadata)
  const k8s = logData.kubernetes || {};
  const service = logData.service
    || logData.container_name
    || k8s.container_name
    || k8s.labels?.app
    || k8s.labels?.['app.kubernetes.io/name']
    || 'unknown';
  const hostname = extractHostname(logData);

  return {
    time: logData.time || (logData.date ? new Date(logData.date * 1000).toISOString() : new Date().toISOString()),
    service,
    level: normalizeLevel(logData.level),
    message: logData.message || logData.log || '',
    ...correlation.ids,
    metadata: {
      ...correlation.metadata,
      ...logData.metadata,
      ...(hostname && { hostname }),
      container_id: logData.container_id || k8s.container_id,
      container_short_id: logData.container_short_id,
      // Include k8s metadata if present
      ...(Object.keys(k8s).length > 0 && {
        kubernetes: {
          pod_name: k8s.pod_name,
          namespace_name: k8s.namespace_name,
          container_name: k8s.container_name,
          pod_id: k8s.pod_id,
          host: k8s.host,
          labels: k8s.labels,
        },
      }),
    },
  };
};

/** A log left out, as the sender reads it. One without `index` is about a record a hook made. */
interface SenderRejection {
  /** Position in what was sent. */
  index?: number;
  reason: IngestRejection['reason'] | 'invalid';
  /** For an invalid log: which field, and why. */
  detail?: string;
}

const forSender = (rejected: IngestRejection[], positions?: number[]): SenderRejection[] =>
  rejected.map(({ index, reason }) => (index === null ? { reason } : { index: positions?.[index] ?? index, reason }));

const MAX_DETAIL_ISSUES = 3;

/**
 * The logs of a request that takes each one on its own (an array, NDJSON, a
 * single log): the valid ones with the position they had, the first of the
 * others as the sender hears about them, and how many those are in all.
 * `error` is about the first of them.
 *
 * Invalid logs are cheap and leave nothing behind, and a long list is read in
 * turns with the other requests.
 */
const readLogs = async (rawLogs: unknown[]) => {
  const logs: LogInput[] = [];
  const positions: number[] = [];
  const invalid: SenderRejection[] = [];
  let invalidCount = 0;
  let error: object | undefined;
  const turn = takingTurns();
  for (let index = 0; index < rawLogs.length; index++) {
    if (index % 64 === 63) await turn();
    // Once anything was valid the request is read to its end: good logs are never left behind.
    if (index === INVALID_BEFORE_GIVING_UP && logs.length === 0) {
      invalidCount += rawLogs.length - index;
      break;
    }
    const raw = rawLogs[index] as any;
    const listed = invalid.length < MAX_LISTED_INVALID;
    // Without a message a log is invalid whatever else it holds: nothing to find out once no more are listed.
    if (!listed && !(raw?.message || raw?.log || raw?.MESSAGE)) {
      invalidCount++;
      continue;
    }
    let parsed: ReturnType<typeof logSchema.safeParse>;
    try {
      parsed = logSchema.safeParse(normalizeLogData(raw));
    } catch {
      // Not an object, or a field of a form that cannot be read: it costs itself, not the request.
      const detail = 'not a readable log';
      invalidCount++;
      if (listed) invalid.push({ index, reason: 'invalid', detail });
      error ??= { message: detail };
      continue;
    }
    if (parsed.success) {
      logs.push(parsed.data);
      positions.push(index);
      continue;
    }
    invalidCount++;
    if (!listed) continue;
    const detail = parsed.error.issues
      .slice(0, MAX_DETAIL_ISSUES)
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    invalid.push({ index, reason: 'invalid', detail });
    error ??= parsed.error.format();
  }
  return { logs, positions, invalid, invalidCount, error };
};

/**
 * Stores the logs and answers with the ones left out, in the order they were
 * sent. `rejectedCount` is there when not all of them are listed.
 */
const ingestEach = async (
  { logs, positions, invalid, invalidCount }: Awaited<ReturnType<typeof readLogs>>,
  projectId: string
) => {
  const result = await ingestionService.ingestLogs(logs, projectId);
  const rejected = [...invalid, ...forSender(result.rejected, positions)].sort(
    (a, b) => (a.index ?? Infinity) - (b.index ?? Infinity)
  );
  const rejectedCount = invalidCount + result.rejected.length;
  return {
    received: result.received,
    ...(rejected.length > 0 && { rejected }),
    ...(rejectedCount > rejected.length && { rejectedCount }),
    timestamp: new Date().toISOString(),
  };
};

/** Logs in a body, whatever its form. */
const logsIn = (body: any): number => {
  if (Array.isArray(body?._ndjsonLogs)) return body._ndjsonLogs.length;
  if (Array.isArray(body?.logs)) return body.logs.length;
  if (!Array.isArray(body)) return 1;
  return body.reduce((sum: number, item: any) => sum + (Array.isArray(item?.logs) ? item.logs.length : 1), 0);
};

/** A large batch gets the time it needs at 100 KB a second, within two minutes. */
const receiveMs = (length: number) => Math.min(Math.max(30_000, length / 100), 120_000);

const ingestionRoutes: FastifyPluginAsync = async (fastify) => {
  // Takes part in the memory budget of the exports: a full server answers 503
  // with Retry-After and the sender keeps its logs.
  boundBodies(
    fastify,
    (request, body) => {
      const logs = logsIn(body);
      return exportCost(Number(request.headers['content-length']) || 0, { records: logs, messages: logs * 4 });
    },
    { receiveMs }
  );

  // Add parser for Fluent Bit's NDJSON format (application/x-ndjson)
  const unreadable = (kind: string, err: any): Error & { statusCode?: number } =>
    err.statusCode === 413 ? err : Object.assign(new Error(`Invalid ${kind}: ${err.message}`), { statusCode: 400 });

  fastify.addContentTypeParser('application/x-ndjson', { parseAs: 'string' }, (_req, body, done) => {
    const text = body.toString();
    const parsed = needsCounting(text) ? assertParseable(text).then(() => parseNdjson(text)) : parseNdjson(text);
    parsed.then(
      (logs) => done(null, { _ndjsonLogs: logs }),
      (err) => done(unreadable('NDJSON', err), undefined)
    );
  });

  // Override default JSON parser to handle NDJSON disguised as application/json
  // Fluent Bit sometimes sends json_lines with application/json content-type
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const failed = (err: unknown) => done(unreadable('JSON', err), undefined);
    try {
      const bodyStr = body?.toString()?.trim() || '';
      // Empty body - return empty object (Fastify 5 compatibility)
      if (!bodyStr) return done(null, {});
      const large = needsCounting(bodyStr);
      // One line, as serialisers write it: parsed at once.
      if (!large && !bodyStr.includes('\n')) return done(null, JSON.parse(bodyStr));
      const read = async () => {
        if (large) await assertParseable(bodyStr);
        // NDJSON disguised as JSON: parsed line by line, with the same size guard
        if (await looksLikeNdjson(bodyStr)) return { _ndjsonLogs: await parseNdjson(bodyStr) };
        return JSON.parse(bodyStr);
      };
      read().then((value) => done(null, value), failed);
    } catch (err) {
      failed(err);
    }
  });

  // POST /api/v1/ingest/single - Ingest logs from Fluent Bit (supports single or batch via NDJSON)
  fastify.post('/api/v1/ingest/single', {
    bodyLimit: INGEST_BODY_BYTES,
    config: {
      rateLimit: {
        max: config.RATE_LIMIT_MAX, // configurable via RATE_LIMIT_MAX env var
        timeWindow: config.RATE_LIMIT_WINDOW
      }
    },
    schema: {
      description: 'Ingest a single log entry (optimized for Fluent Bit)',
      tags: ['ingestion'],
      body: {
        type: 'object',
        properties: {
          time: { type: 'string' },
          date: { type: 'number' },
          service: { type: 'string' },
          container_name: { type: 'string' },
          level: { type: 'string' },
          message: { type: 'string' },
          log: { type: 'string' },
          metadata: { type: 'object' },
          trace_id: { type: 'string' },
        },
        additionalProperties: true,
      },
      response: {
        200: {
          type: 'object',
          properties: {
            received: { type: 'number' },
            rejected: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'number' },
                  reason: { type: 'string' },
                  detail: { type: 'string' },
                },
              },
            },
            rejectedCount: { type: 'number' },
            timestamp: { type: 'string' },
          },
        },
        400: {
          type: 'object',
          properties: {
            error: { type: 'string' },
            details: { type: 'object' },
          },
        },
        401: {
          type: 'object',
          properties: {
            error: { type: 'string' },
          },
        },
      },
    },
    handler: async (request: any, reply) => {
      // Get projectId from authenticated request (set by auth plugin)
      const projectId = request.projectId;

      if (!projectId) {
        return reply.code(401).send({
          error: 'Project context missing',
        });
      }

      // Check if this is a batch from NDJSON parsing
      const rawLogs: any[] = request.body._ndjsonLogs
        ? request.body._ndjsonLogs
        : [request.body];

      const read = await readLogs(rawLogs);
      if (read.logs.length === 0 && read.error) {
        return reply.code(400).send({
          error: 'Validation error',
          details: read.error,
        });
      }
      return ingestEach(read, projectId);
    },
  });

  // POST /api/v1/ingest - Ingest logs
  fastify.post('/api/v1/ingest', {
    bodyLimit: 50 * 1024 * 1024, // 50MB for large batches
    config: {
      rateLimit: {
        max: config.RATE_LIMIT_MAX, // configurable via RATE_LIMIT_MAX env var
        timeWindow: config.RATE_LIMIT_WINDOW
      }
    },
    schema: {
      description: 'Ingest logs in batch',
      tags: ['ingestion'],
      body: {
        oneOf: [
          {
            type: 'object',
            properties: {
              logs: {
                type: 'array',
                items: { type: 'object' },
              },
            },
          },
          {
            type: 'array',
            items: { type: 'object' },
          },
        ],
      },
      response: {
        200: {
          type: 'object',
          properties: {
            received: { type: 'number' },
            rejected: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'number' },
                  reason: { type: 'string' },
                  detail: { type: 'string' },
                },
              },
            },
            rejectedCount: { type: 'number' },
            timestamp: { type: 'string' },
          },
        },
        400: {
          type: 'object',
          properties: {
            error: { type: 'string' },
            details: { type: 'object' },
          },
        },
        401: {
          type: 'object',
          properties: {
            error: { type: 'string' },
          },
        },
      },
    },
    handler: async (request: any, reply) => {
      // Get projectId from authenticated request (set by auth plugin)
      const projectId = request.projectId;

      if (!projectId) {
        return reply.code(401).send({
          error: 'Project context missing',
        });
      }

      const body = request.body;

      // Support multiple payload formats:
      // 1. Standard: {"logs": [{...}, {...}]}
      // 2. Array of logs: [{...}, {...}] (e.g. Vector with codec: json)
      // 3. Array of wrapped: [{"logs": [{...}]}, {"logs": [{...}]}] (e.g. Vector with VRL wrapping)
      if (Array.isArray(body)) {
        // Check if it's format 3: array of {"logs": [...]} objects
        const isWrappedArray = body.length > 0 && body.every(
          (item: any) => item && typeof item === 'object' && Array.isArray(item.logs)
        );

        const count = isWrappedArray ? body.reduce((sum: number, item: any) => sum + item.logs.length, 0) : body.length;
        if (count > MAX_LOGS_PER_REQUEST) throw tooManyLogs();

        let rawLogs: any[];
        if (isWrappedArray) {
          // Flatten: [{"logs": [a]}, {"logs": [b]}] → [a, b]
          rawLogs = body.flatMap((item: any) => item.logs);
        } else {
          // Direct array: [log1, log2]
          rawLogs = body;
        }

        const read = await readLogs(rawLogs);
        if (read.logs.length === 0) {
          return reply.code(400).send({
            error: 'Validation error',
            details: read.error ?? { message: 'Empty batch' },
          });
        }
        return ingestEach(read, projectId);
      }

      // Standard format: {"logs": [...]}
      // Refused before the schema, which reads every item before it looks at how many they are.
      if (Array.isArray(body?.logs) && body.logs.length > MAX_BATCH_LOGS) {
        return reply.code(400).send({
          error: 'Validation error',
          details: { _errors: [], logs: { _errors: [`Too big: expected array to have <=${MAX_BATCH_LOGS} items`] } },
        });
      }
      const parseResult = ingestRequestSchema.safeParse(body);

      if (!parseResult.success) {
        return reply.code(400).send({
          error: 'Validation error',
          details: parseResult.error.format(),
        });
      }

      const { logs } = parseResult.data;

      // Ingest logs
      const result = await ingestionService.ingestLogs(logs, projectId);

      return {
        received: result.received,
        ...(result.rejected.length > 0 && { rejected: forSender(result.rejected) }),
        timestamp: new Date().toISOString(),
      };
    },
  });

  // GET /api/v1/stats - Get log statistics
  fastify.get('/api/v1/stats', {
    schema: {
      description: 'Get log statistics',
      tags: ['ingestion'],
      querystring: {
        type: 'object',
        properties: {
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { from, to } = request.query as { from?: string; to?: string };

      // Get projectId from authenticated request (set by auth plugin)
      const projectId = request.projectId;

      if (!projectId) {
        return reply.code(401).send({
          error: 'Project context missing',
        });
      }

      const stats = await ingestionService.getStats(
        projectId,
        from ? new Date(from) : undefined,
        to ? new Date(to) : undefined
      );

      return stats;
    },
  });
};

export default ingestionRoutes;
