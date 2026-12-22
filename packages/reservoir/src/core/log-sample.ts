// ============================================================================
// A random sample of the logs of a range, on any engine
// ============================================================================
// Uniform over the whole range, reproducible with the same seed, and about as
// cheap on billions of logs as on a few million:
//
// - with up to `scanLimit` logs, every log is read and the `size` with the
//   smallest seeded hash of their id are kept;
// - with more, only random time windows are read, spread over the range and
//   covering about `scanLimit` logs: the range is cut into equal strata and a
//   window of the same share is placed at random in each, wrapping around, so
//   every instant has the same chance. The same order then picks the sample,
//   and the result says it: logs of one window are not independent.
//
// "Smallest hash" is the id rotated at a place the seed picks: every engine can
// compute it, so the same data gives the same sample on all three.
//
// When too few logs match in the windows (a rare filter), they grow until
// enough do or the whole range is read; a read that hits the time limit leaves
// the smaller sample, unless that one is empty. Engine native sampling is not used: TABLESAMPLE picks
// pages before any filter and takes no account of compressed chunks,
// ClickHouse SAMPLE needs a sampling key in the table, and MongoDB $sample
// takes no seed.

import { LOG_SAMPLE_SCAN_LIMIT, LOG_SAMPLE_WINDOWS } from './constants.js';
import { asQueryTimeout, QueryTimeoutError } from './errors.js';
import { isVolumeOnlyFilter } from './log-volume.js';
import type { LogFilterParams, LogSampleParams, LogSampleResult, SampledLog } from './types.js';

/** `from` included, `to` excluded, epoch milliseconds. */
export interface SampleWindow {
  from: number;
  to: number;
}

/** The filters an index or a volume aggregate answers: projects, range, service and level. */
export function sampleScope(params: LogSampleParams): LogFilterParams {
  const { projectId, from, to, fromExclusive, toExclusive, service, level, exclude } = params;
  return {
    projectId,
    from,
    to,
    ...(fromExclusive !== undefined ? { fromExclusive } : {}),
    ...(toExclusive !== undefined ? { toExclusive } : {}),
    ...(service !== undefined ? { service } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(exclude ? { exclude: { service: exclude.service, level: exclude.level } } : {}),
  };
}

/**
 * Where the sample order starts in the text of an id: inside its last group,
 * which is random in time ordered UUIDs too.
 */
export const sampleOrderAt = (seed: number): number => 24 + (seed % 12);

/** The time of one sample: what the caller gives, never past the limit of one log read. 0 is none. */
export function sampleTimeLimit(asked: number | undefined, readLimit: number): number | undefined {
  const limits = [asked, readLimit].filter((ms): ms is number => ms !== undefined && ms > 0);
  return limits.length > 0 ? Math.min(...limits) : undefined;
}

/** `limitMs`, when given, is what is left of the time of the whole sample. */
export interface LogSampleSource {
  /** Logs of `sampleScope`; `exact` when counted, not estimated. */
  volume(limitMs?: number): Promise<{ rows: number; exact: boolean }>;
  /** Logs matching every filter, inside the windows when given. */
  count(windows: SampleWindow[] | undefined, limitMs?: number): Promise<number>;
  /** The `size` matching logs first in the seeded order. */
  rows(windows: SampleWindow[] | undefined, size: number, seed: number, limitMs?: number): Promise<SampledLog[]>;
}

/** Volume assumed when it cannot be counted in time. */
const UNKNOWN_VOLUME = 1e10;
const MAX_ROUNDS = 4;
/** Share of the remaining time a wider read may take: the rest reads the rows already counted. */
const WIDER_SHARE = 0.7;

/** mulberry32: a small seeded generator in [0, 1). */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const strataOf = (span: number, fraction: number): number =>
  Math.max(1, Math.min(LOG_SAMPLE_WINDOWS, Math.floor(span * fraction)));

/** Windows covering about `fraction` of `[fromMs, toMs]` (both included), ascending. */
export function sampleWindows(fromMs: number, toMs: number, fraction: number, seed: number): SampleWindow[] {
  const span = toMs - fromMs + 1;
  const strata = strataOf(span, fraction);
  const next = random(seed);
  const windows: SampleWindow[] = [];
  for (let i = 0; i < strata; i++) {
    const start = fromMs + Math.floor((i * span) / strata);
    const end = fromMs + Math.floor(((i + 1) * span) / strata);
    const length = end - start;
    if (length <= 0) continue;
    const width = Math.min(length, Math.max(1, Math.round(length * fraction)));
    const at = start + Math.floor(next() * length);
    if (at + width <= end) windows.push({ from: at, to: at + width });
    else windows.push({ from: start, to: start + (at + width - end) }, { from: at, to: end });
  }
  return windows;
}

/** `promise`, or a QueryTimeoutError after `limitMs`. */
async function within<T>(promise: Promise<T>, limitMs: number | undefined): Promise<T> {
  if (limitMs === undefined) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new QueryTimeoutError(limitMs)), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runLogSample(params: LogSampleParams, source: LogSampleSource): Promise<LogSampleResult> {
  const fromMs = params.from.getTime();
  const toMs = params.to.getTime();
  const span = toMs - fromMs + 1;
  const scanLimit = params.scanLimit ?? LOG_SAMPLE_SCAN_LIMIT;
  const deadline = params.timeoutMs ? performance.now() + params.timeoutMs : undefined;
  /** What is left of the time, or of a share of it. */
  const left = (share = 1): number | undefined => {
    if (deadline === undefined) return undefined;
    const ms = deadline - performance.now();
    if (ms <= 0) throw new QueryTimeoutError(params.timeoutMs!);
    return Math.max(1, Math.floor(ms * share));
  };

  let volume = { rows: UNKNOWN_VOLUME, exact: false };
  try {
    const limit = left();
    volume = await within(source.volume(limit), limit);
  } catch (err) {
    if (!asQueryTimeout(err, 0)) throw err;
  }

  // A power of two, so engines whose volume is an estimate still agree.
  let fraction = volume.rows <= scanLimit ? 1 : 2 ** -Math.ceil(Math.log2(volume.rows / scanLimit));
  let best:
    | { windows: SampleWindow[] | undefined; matched: number; share: number; strata: number; rows?: SampledLog[] }
    | undefined;
  let tooSlow: unknown;
  let shrunk = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (round === MAX_ROUNDS - 1) fraction = 1;
    const windows = fraction < 1 ? sampleWindows(fromMs, toMs, fraction, params.seed) : undefined;
    const share = windows ? windows.reduce((sum, w) => sum + (w.to - w.from), 0) / span : 1;
    const limit = () => left(best ? WIDER_SHARE : 1);
    let matched: number;
    let rows: SampledLog[] | undefined;
    try {
      // Over the whole range the rows come first: when they are fewer than
      // asked there is nothing left to count, and a rare filter is read once.
      if (!windows) rows = await source.rows(undefined, params.size, params.seed, limit());
      matched = rows && rows.length < params.size ? rows.length : await source.count(windows, limit());
    } catch (err) {
      if (!asQueryTimeout(err, 0)) throw err;
      tooSlow = err;
      // A larger part was too slow: the smaller one already read stands.
      if (best) break;
      if (shrunk) throw err;
      shrunk = true;
      fraction /= 10;
      continue;
    }
    best = { windows, matched, share, strata: strataOf(span, fraction), rows };
    if (!windows || matched >= params.size / 2) break;
    fraction = Math.min(1, fraction * Math.max(4, params.size / Math.max(matched, 1)));
  }
  const { windows, matched, share, strata } = best!;
  // Nothing in the part that could be read says nothing about the range.
  if (windows && matched === 0 && tooSlow) throw asQueryTimeout(tooSlow, params.timeoutMs ?? 0);

  const logs = best!.rows ?? (matched === 0 ? [] : await source.rows(windows, params.size, params.seed, left()));
  if (!windows) {
    const exact = matched <= params.size;
    // Logs may arrive between the two reads.
    return { logs, total: exact ? logs.length : matched, exact, totalEstimated: false };
  }
  const counted = volume.exact && isVolumeOnlyFilter(params);
  return {
    logs,
    total: counted ? volume.rows : Math.max(logs.length, Math.round(matched / share)),
    exact: false,
    totalEstimated: !counted,
    windows: { strata, coverage: share, matched },
  };
}
