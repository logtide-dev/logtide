import { createHash } from 'node:crypto';

/**
 * Consistent probability sampling of spans (W3C trace context level 2, the
 * OpenTelemetry rules): a span is kept when the 56 bit randomness of its trace
 * is at or above the rejection threshold of the project rate. All values are
 * 56 bit integers handled as BigInt.
 */

export const RANDOMNESS_BITS = 56n;
const SPACE = 1n << RANDOMNESS_BITS;
const SPACE_NUMBER = Number(SPACE);
const MAX_OT_LENGTH = 256;

const TH_PATTERN = /^[0-9a-f]{1,14}$/i;
const RV_PATTERN = /^[0-9a-f]{14}$/i;
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/i;

let lastRate: number | null = null;
let lastThreshold = 0n;

/**
 * Rejection threshold T of a rate in percent (0.1 to 100, up to 3 decimals,
 * else RangeError): ceil((100000 - round(percent * 1000)) * 2^56 / 100000).
 */
export function rateToThreshold(percent: number): bigint {
  if (percent === lastRate) return lastThreshold;
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0.1 || percent > 100) {
    throw new RangeError('Sampling rate must be between 0.1 and 100 percent');
  }
  const thousandths = Math.round(percent * 1000);
  if (Math.abs(percent * 1000 - thousandths) > 1e-6) {
    throw new RangeError('Sampling rate takes at most 3 decimals');
  }
  const threshold = (BigInt(100000 - thousandths) * SPACE + 99999n) / 100000n;
  lastRate = percent;
  lastThreshold = threshold;
  return threshold;
}

export interface ParsedTraceState {
  th: bigint | null;
  rv: bigint | null;
}

const NO_STATE: ParsedTraceState = Object.freeze({ th: null, rv: null });

/**
 * `ot` entry of a W3C tracestate: th (1 to 14 hex digits, right padded with
 * zeros to 14) and rv (exactly 14 hex digits), case insensitive. Two `ot`
 * entries, an `ot` value over 256 characters or an ot value with an empty or
 * malformed field: both fields null. A bad th or rv alone makes only that
 * field null. Never throws.
 */
export function parseTraceState(traceState: string | undefined): ParsedTraceState {
  if (!traceState || traceState.indexOf('ot=') === -1) return NO_STATE;

  let value: string | null = null;
  let start = 0;
  while (start <= traceState.length) {
    let end = traceState.indexOf(',', start);
    if (end === -1) end = traceState.length;
    const entry = traceState.slice(start, end).trim();
    if (entry.startsWith('ot=')) {
      if (value !== null) return NO_STATE;
      value = entry.slice(3);
    }
    start = end + 1;
  }
  if (value === null || value.length > MAX_OT_LENGTH) return NO_STATE;

  let th: bigint | null = null;
  let rv: bigint | null = null;
  for (const field of value.split(';')) {
    const colon = field.indexOf(':');
    if (colon < 1 || colon === field.length - 1) return NO_STATE;
    const key = field.slice(0, colon);
    const raw = field.slice(colon + 1);
    if (key === 'th') {
      th = TH_PATTERN.test(raw) ? BigInt('0x' + raw.padEnd(14, '0')) : null;
    } else if (key === 'rv') {
      rv = RV_PATTERN.test(raw) ? BigInt('0x' + raw) : null;
    }
  }
  return { th, rv };
}

/**
 * rv when present, else the last 14 hex digits of a 32 hex digit trace id,
 * else (any other id) the first 56 bits of sha256(traceId).
 */
export function traceRandomness(traceId: string, rv: bigint | null): bigint {
  if (rv !== null) return rv;
  if (TRACE_ID_PATTERN.test(traceId)) return BigInt('0x' + traceId.slice(18));
  return BigInt('0x' + createHash('sha256').update(traceId).digest('hex').slice(0, 14));
}

export interface SpanDecision {
  keep: boolean;
  weight: number;
}

let lastTraceId: string | null = null;
let lastTraceState: string | undefined;
let lastPercent = 0;
let lastDecision: SpanDecision | null = null;

/**
 * keep = randomness >= rateToThreshold(percent); weight = max(100 / percent,
 * 2^56 / (2^56 - th)) (th null counts as 1, and so does a th above the randomness
 * of the span: no sampler with that threshold kept it). Only the project threshold
 * decides keep, so spans of one trace never split on differing th. The result
 * of the previous call is returned again for the same inputs (spans of a
 * trace arrive together); treat it as read only.
 */
export function decideSpan(span: { traceId: string; traceState?: string }, percent: number): SpanDecision {
  if (
    lastDecision !== null &&
    span.traceId === lastTraceId &&
    span.traceState === lastTraceState &&
    percent === lastPercent
  ) {
    return lastDecision;
  }

  const threshold = rateToThreshold(percent);
  const { th, rv } = parseTraceState(span.traceState);
  const randomness = traceRandomness(span.traceId, rv);
  const keep = randomness >= threshold;
  const upstream = th === null || randomness < th ? 1 : SPACE_NUMBER / Number(SPACE - th);
  const decision: SpanDecision = { keep, weight: Math.max(100 / percent, upstream) };

  lastTraceId = span.traceId;
  lastTraceState = span.traceState;
  lastPercent = percent;
  lastDecision = decision;
  return decision;
}
