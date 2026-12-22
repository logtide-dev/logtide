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
//   every instant has the same chance. The same hash then picks the sample.
//
// When too few logs match in the windows (a rare filter), they grow until
// enough do or the whole range is read; a read that hits the time limit leaves
// the smaller sample. Engine native sampling is not used: TABLESAMPLE picks
// pages before any filter and takes no account of compressed chunks,
// ClickHouse SAMPLE needs a sampling key in the table, and MongoDB $sample
// takes no seed.

import { LOG_SAMPLE_SCAN_LIMIT, LOG_SAMPLE_WINDOWS } from './constants.js';
import { asQueryTimeout } from './errors.js';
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

export interface LogSampleSource {
  /** Logs of `sampleScope`; `exact` when counted, not estimated. */
  volume(): Promise<{ rows: number; exact: boolean }>;
  /** Logs matching every filter, inside the windows when given. */
  count(windows: SampleWindow[] | undefined): Promise<number>;
  /** The `size` matching logs with the smallest seeded hash. */
  rows(windows: SampleWindow[] | undefined, size: number, seed: number): Promise<SampledLog[]>;
}

/** Volume assumed when it cannot be counted in time. */
const UNKNOWN_VOLUME = 1e10;
const MAX_ROUNDS = 4;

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

/** Windows covering about `fraction` of `[fromMs, toMs]` (both included), ascending. */
export function sampleWindows(fromMs: number, toMs: number, fraction: number, seed: number): SampleWindow[] {
  const span = toMs - fromMs + 1;
  const strata = Math.max(1, Math.min(LOG_SAMPLE_WINDOWS, Math.floor(span * fraction)));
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

export async function runLogSample(params: LogSampleParams, source: LogSampleSource): Promise<LogSampleResult> {
  const fromMs = params.from.getTime();
  const toMs = params.to.getTime();
  const scanLimit = params.scanLimit ?? LOG_SAMPLE_SCAN_LIMIT;

  let volume = { rows: UNKNOWN_VOLUME, exact: false };
  try {
    volume = await source.volume();
  } catch (err) {
    if (!asQueryTimeout(err, 0)) throw err;
  }

  let fraction = volume.rows <= scanLimit ? 1 : scanLimit / volume.rows;
  let best: { windows: SampleWindow[] | undefined; matched: number; share: number; rows?: SampledLog[] } | undefined;
  let shrunk = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (round === MAX_ROUNDS - 1) fraction = 1;
    const windows = fraction < 1 ? sampleWindows(fromMs, toMs, fraction, params.seed) : undefined;
    const share = windows ? windows.reduce((sum, w) => sum + (w.to - w.from), 0) / (toMs - fromMs + 1) : 1;
    let matched: number;
    let rows: SampledLog[] | undefined;
    try {
      // Over the whole range the rows come first: when they are fewer than
      // asked there is nothing left to count, and a rare filter is read once.
      if (!windows) rows = await source.rows(undefined, params.size, params.seed);
      matched = rows && rows.length < params.size ? rows.length : await source.count(windows);
    } catch (err) {
      if (!asQueryTimeout(err, 0)) throw err;
      // A larger part was too slow: the smaller one already read stands.
      if (best) break;
      if (shrunk) throw err;
      shrunk = true;
      fraction /= 10;
      continue;
    }
    best = { windows, matched, share, rows };
    if (!windows || matched >= params.size / 2) break;
    fraction = Math.min(1, fraction * Math.max(4, params.size / Math.max(matched, 1)));
  }
  const { windows, matched, share } = best!;

  const logs = best!.rows ?? (matched === 0 ? [] : await source.rows(windows, params.size, params.seed));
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
  };
}
