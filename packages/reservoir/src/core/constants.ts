// Limits and defaults of the 1.6 reservoir contract (spec 6.4, plan D6).
// The client enforces them before any engine call; engines may rely on them.

import type { SpanKind } from './types.js';

/** Most buckets one histogram call may return. */
export const MAX_HISTOGRAM_BUCKETS = 1000;

export const FACETS_DEFAULT_LIMIT = 10;
export const FACETS_MAX_LIMIT = 50;
export const FACETS_MAX_FIELDS = 20;
/**
 * Facets count the newest matching logs among the newest FACETS_SCAN_LIMIT
 * logs of each project in the window, at most FACETS_SAMPLE_SIZE of them, so their cost does
 * not grow with the project (both are also the most a caller may ask for).
 */
export const FACETS_SAMPLE_SIZE = 20_000;
export const FACETS_SCAN_LIMIT = 2_000_000;
/** Logs of the patterns sample (default and maximum). */
export const LOG_SAMPLE_SIZE = 20_000;
/** Logs one sample reads from, about: more than this and only random time windows are read (log-sample.ts). */
export const LOG_SAMPLE_SCAN_LIMIT = 500_000;
export const LOG_SAMPLE_WINDOWS = 200;
/** Characters of each sampled message. */
export const LOG_SAMPLE_MESSAGE_CHARS = 1_000;

export const DISCOVER_DEFAULT_SAMPLE_SIZE = 1000;
export const DISCOVER_MAX_SAMPLE_SIZE = 5000;
/** Levels of nesting a key can have: `a.b` is the default, `depth` asks for more. */
export const DISCOVER_DEFAULT_DEPTH = 2;
export const DISCOVER_MAX_DEPTH = 6;
/** Most minutes one discoverMetadataKeys call can be narrowed to. */
export const DISCOVER_MAX_MINUTES = 60;
export const SERVICE_ACTIVITY_DEFAULT_MINUTES = 10;
export const SERVICE_ACTIVITY_DEFAULT_LIMIT = 1000;
/**
 * Logs MongoDB reads at most, in time, for the minutes its counts do not
 * answer for. Past it the answer says it is not complete.
 */
export const SERVICE_ACTIVITY_RAW_MS = 3 * 60 * 60 * 1000;
/** Most keys one discoverMetadataKeys call returns (busiest first, then key byte order). */
export const DISCOVER_MAX_KEYS = 500;

export const OPERATION_STATS_DEFAULT_LIMIT = 100;
export const OPERATION_STATS_MAX_LIMIT = 500;
/** Longest accepted `operationExact` of getOperationStats and of the trace filters. */
export const OPERATION_EXACT_MAX_LENGTH = 500;

/** Values per list returned by getTraceFacets when `limit` is omitted, and the most it may ask for. */
export const TRACE_FACETS_DEFAULT_LIMIT = 20;
export const TRACE_FACETS_MAX_LIMIT = 100;

/** Entry span kinds used by getOperationStats and getLatencyHistogram when `kinds` is omitted. */
export const DEFAULT_OPERATION_KINDS: readonly SpanKind[] = Object.freeze(['SERVER', 'CONSUMER'] as SpanKind[]);

/** Upper-inclusive latency bucket bounds in milliseconds (log scaled, 1 ms to 60 s). */
export const LATENCY_HISTOGRAM_BOUNDS_MS: readonly number[] = Object.freeze([
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000,
]);

/** Bounds of `SpanTimeseriesParams.bucketSeconds` (one minute to one day). */
export const SPAN_TIMESERIES_MIN_BUCKET_SECONDS = 60;
export const SPAN_TIMESERIES_MAX_BUCKET_SECONDS = 86_400;

/** Largest sessions page. */
export const SESSIONS_MAX_LIMIT = 200;

/**
 * Default server-side time limit of the log analytics reads (count,
 * histogram, facets, metadata key discovery) on ClickHouse and MongoDB:
 * the backend's production Timescale `statement_timeout`.
 */
export const ANALYTICS_TIMEOUT_MS = 30_000;

/** Longest `[from, to]` of a span analytics read (31 days). */
export const SPAN_ANALYTICS_MAX_RANGE_MS = 31 * 86_400_000;
/** Longest `[from, to]` of a span analytics read grouped by an attribute (7 days). */
export const SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS = 7 * 86_400_000;
/** Most time buckets one span analytics read may span. */
export const SPAN_ANALYTICS_MAX_BUCKETS = 1000;

/** Groups returned by aggregateSpans when `limit` is omitted, and the most it may ask for. */
export const SPAN_AGGREGATE_DEFAULT_LIMIT = 20;
export const SPAN_AGGREGATE_MAX_LIMIT = 100;
/** Most groups `onlyGroups` of aggregateSpans may name, and the largest `minStored`. */
export const SPAN_AGGREGATE_MAX_ONLY_GROUPS = 100;
export const SPAN_AGGREGATE_MAX_MIN_STORED = 1_000_000;
/** `totalGroups` of aggregateSpans counts at most this many groups (the cap means "at least"). */
export const SPAN_AGGREGATE_TOTAL_GROUPS_CAP = 10_000;
/** The span attribute that names the conversation of a span. */
export const SPAN_CONVERSATION_ATTRIBUTE = 'gen_ai.conversation.id';
/** `gen_ai.operation.name` values of a model call; other spans of a conversation carry no tokens. */
export const SPAN_CONVERSATION_CALL_OPERATIONS: readonly string[] = Object.freeze(['chat', 'text_completion', 'generate_content']);
/** Token attributes, the current spelling first and the older one when the first is not a usable value. */
export const SPAN_CONVERSATION_TOKEN_KEYS = Object.freeze({
  input: Object.freeze(['gen_ai.usage.input_tokens', 'gen_ai.usage.prompt_tokens']),
  output: Object.freeze(['gen_ai.usage.output_tokens', 'gen_ai.usage.completion_tokens']),
});
/** `gen_ai.operation.name` values of the spans whose tokens are billed: the model calls and the embeddings. */
export const SPAN_TOKEN_USAGE_OPERATIONS: readonly string[] = Object.freeze([...SPAN_CONVERSATION_CALL_OPERATIONS, 'embeddings']);
/** Cached input tokens: part of the input tokens (OpenTelemetry GenAI), unless they exceed them. The older spelling of the write is read when the current one is not usable. */
export const SPAN_CACHE_TOKEN_KEYS = Object.freeze({
  read: Object.freeze(['gen_ai.usage.cache_read.input_tokens']),
  write: Object.freeze(['gen_ai.usage.cache_write.input_tokens', 'gen_ai.usage.cache_creation.input_tokens']),
});
/** Token kinds with a price of their own that is not applied: a call reporting any of them is marked. */
export const SPAN_UNPRICED_TOKEN_KEYS: readonly string[] = Object.freeze([
  'gen_ai.usage.reasoning.output_tokens',
  'gen_ai.usage.audio.input_tokens',
  'gen_ai.usage.audio.output_tokens',
]);
/** The model and the provider of a span: the first of the keys holding a non-empty string. */
export const SPAN_MODEL_KEYS: readonly string[] = Object.freeze(['gen_ai.response.model', 'gen_ai.request.model']);
export const SPAN_PROVIDER_KEYS: readonly string[] = Object.freeze(['gen_ai.provider.name', 'gen_ai.system']);
/** Most context thresholds getSpanTokenUsage takes. */
export const SPAN_TOKEN_USAGE_MAX_THRESHOLDS = 256;
/** A token value above this counts 0 (so does a digit string longer than 16 characters), so no engine overflows. */
export const SPAN_CONVERSATION_MAX_TOKEN_VALUE = 1e15;
/** Conversations returned by getSpanConversations when `limit` is omitted, the most it may ask for, and the largest `offset`. */
export const SPAN_CONVERSATIONS_DEFAULT_LIMIT = 50;
export const SPAN_CONVERSATIONS_MAX_LIMIT = 100;
/** The most conversations one list read returns: what a search of their first messages looks through. */
export const SPAN_CONVERSATIONS_MAX_CANDIDATES = 500;
/** Model calls getSpanConversationOpenings returns of one conversation: enough to find its first message. */
export const SPAN_CONVERSATION_OPENING_CALLS = 3;
export const SPAN_CONVERSATIONS_MAX_OFFSET = 10_000;
/** Longest conversation id and search text. */
export const SPAN_CONVERSATION_ID_MAX_LENGTH = 500;
/** Turns getSpanConversationTurns returns when `limit` is omitted, and the most it may ask for. */
export const SPAN_CONVERSATION_TURNS_MAX_LIMIT = 1000;
/** Longest attribute key of a span group-by dimension. */
export const SPAN_GROUP_ATTRIBUTE_MAX_LENGTH = 200;

/** Newest matching spans getSpanAttributeKeys reads, and the most keys it returns (also the default). */
export const SPAN_ATTRIBUTE_KEYS_SAMPLE = 2000;
export const SPAN_ATTRIBUTE_KEYS_MAX = 200;
