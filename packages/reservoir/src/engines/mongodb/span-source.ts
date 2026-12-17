// ============================================================================
// What the span analytics pipelines read: spans, or hourly totals plus spans
// ============================================================================
// The pipelines of apm-queries.ts start with the documents of a SpanSource and
// add up its accumulators. RAW_SPANS reads the spans. totalsSource reads the
// hourly documents of span-totals.ts for the hours they answer for, and the
// spans of the rest of the range reshaped into documents of the same form, so
// grouping, order and limits have one implementation. Percentiles are the one
// difference: `$percentile` has no weights, so over totals they come from
// quantaPercentilesPipeline, with the rank rule of quantilesOfQuanta.

import type { Document } from 'mongodb';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { quantumWidth } from '../../core/duration-quantum.js';
import type { VolumeRange } from '../../core/log-volume.js';

/** The sample weight of a span document: how many spans it stands for, 1 when stored without one. */
export const sampleWeightExpr = (): Document => ({ $ifNull: ['$sample_weight', 1] });

/**
 * Index into `LatencyHistogramResult.counts`: the number of bounds below the
 * duration, so buckets are upper-inclusive (`bounds[i - 1] < d <= bounds[i]`)
 * and durations above the last bound land in the overflow bucket.
 */
export function bucketIndexExpr(bounds: readonly number[] = LATENCY_HISTOGRAM_BOUNDS_MS): Document {
  return { $size: { $filter: { input: [...bounds], cond: { $lt: ['$$this', '$duration_ms'] } } } };
}

/** The percentiles of every span analytics read. */
export const PERCENTILES = [0.5, 0.95, 0.99];

/** The parts of a document a pipeline needs besides its measures (the spans of a mixed read only compute those). */
export type SpanSourceNeed = 'quanta' | 'buckets';

export interface SpanSource {
  collection: 'spans' | 'span_totals';
  /** The stages that leave the documents matching a span filter (buildSpanFilter, entrySpanMatch) with a `time` range. */
  from(filter: Document, need?: SpanSourceNeed): Document[];
  /** `$group` accumulators: weighted count, errors and duration sum, stored spans, largest weight. */
  count: Document;
  errors: Document;
  sum: Document;
  stored: Document;
  weight: Document;
  /** Stages that leave one document per latency bucket (after `from(filter, 'buckets')`), and its bucket index. */
  buckets: { stages: Document[]; index: Document | string };
}

const ERROR: Document = { $eq: ['$status_code', 'ERROR'] };

export const RAW_SPANS: SpanSource = {
  collection: 'spans',
  from: (filter) => [{ $match: filter }],
  count: { $sum: sampleWeightExpr() },
  errors: { $sum: { $cond: [ERROR, sampleWeightExpr(), 0] } },
  sum: { $sum: { $multiply: [sampleWeightExpr(), '$duration_ms'] } },
  stored: { $sum: 1 },
  weight: { $max: sampleWeightExpr() },
  buckets: { stages: [], index: bucketIndexExpr() },
};

// ----------------------------------------------------------------------------
// Totals documents
// ----------------------------------------------------------------------------

/** Largest power of two a whole number of milliseconds is compared with. */
const MAX_POWER = 52;

/**
 * A value per power of two, picked by the size of `input`: nested comparisons
 * (6 per span) instead of `$log`, whose rounding is wrong at some powers.
 */
function byPowerOfTwo(input: string, value: (power: number) => unknown): unknown {
  const pick = (low: number, high: number): unknown => {
    if (low === high) return value(low);
    const middle = Math.ceil((low + high) / 2);
    return { $cond: [{ $lt: [input, 2 ** middle] }, pick(low, middle - 1), pick(middle, high)] };
  };
  // Below 64 every width is 1: one leaf.
  return pick(5, MAX_POWER);
}

/** durationQuantum of `$duration_ms`. */
export function durationQuantumExpr(): Document {
  return {
    $let: {
      vars: { ms: { $max: [0, { $floor: '$duration_ms' }] } },
      in: { $subtract: ['$$ms', { $mod: ['$$ms', byPowerOfTwo('$$ms', (power) => quantumWidth(2 ** power))] }] },
    },
  };
}

/** quantumValue of a quantum field. */
const quantumValueExpr = (quantum: string): Document => ({
  $add: [quantum, byPowerOfTwo(quantum, (power) => (quantumWidth(2 ** power) - 1) / 2)],
});

/** The dimension fields of a totals document. The root flag keeps the field of the spans: null for a root, '-' for any other. */
const TOTALS_DIMENSIONS: Document = {
  project_id: '$project_id',
  service_name: { $ifNull: ['$service_name', null] },
  operation_name: { $ifNull: ['$operation_name', null] },
  kind: { $ifNull: ['$kind', null] },
  status_code: { $ifNull: ['$status_code', null] },
  parent_span_id: { $cond: [{ $in: [{ $ifNull: ['$parent_span_id', ''] }, ['']] }, null, '-'] },
};

const WEIGHTED_DURATION: Document = { $multiply: [sampleWeightExpr(), '$duration_ms'] };

/**
 * The totals documents of the spans of `match` (one hour): `_id` the
 * dimensions and the hour, the measures, and `q` one entry per latency bucket
 * and quantum with its stored spans and weight.
 */
export function hourlyTotalsPipeline(match: Document): Document[] {
  const dimensions = Object.keys(TOTALS_DIMENSIONS);
  return [
    { $match: match },
    {
      $group: {
        _id: { ...TOTALS_DIMENSIONS, time: { $dateTrunc: { date: '$time', unit: 'hour' } }, b: bucketIndexExpr(), q: durationQuantumExpr() },
        n: { $sum: 1 },
        w: { $sum: sampleWeightExpr() },
        wd: { $sum: WEIGHTED_DURATION },
        mw: { $max: sampleWeightExpr() },
      },
    },
    {
      $group: {
        _id: Object.fromEntries([...dimensions, 'time'].map((name) => [name, `$_id.${name}`])),
        n: { $sum: '$n' },
        w: { $sum: '$w' },
        wd: { $sum: '$wd' },
        mw: { $max: '$mw' },
        q: { $push: { b: '$_id.b', q: '$_id.q', n: '$n', w: '$w' } },
      },
    },
  ];
}

/** One span as a totals document; `time` stays the one of the span, which falls in the same buckets as its hour. */
function spanAsTotals(need?: SpanSourceNeed): Document {
  return {
    $project: {
      _id: 0,
      ...TOTALS_DIMENSIONS,
      time: 1,
      n: { $literal: 1 },
      w: sampleWeightExpr(),
      wd: WEIGHTED_DURATION,
      mw: sampleWeightExpr(),
      ...(need === 'buckets' ? { b: [{ b: bucketIndexExpr(), w: sampleWeightExpr() }] } : {}),
      ...(need === 'quanta' ? { q: [{ q: durationQuantumExpr(), n: { $literal: 1 } }] } : {}),
    },
  };
}

const HOUR = 3_600_000;

const timeClause = (r: VolumeRange): Document => ({ [r.fromExclusive ? '$gt' : '$gte']: r.from, [r.toExclusive ? '$lt' : '$lte']: r.to });

/** Reads the whole hours of `hours` (half-open, ascending, not empty) from the totals and the ranges of `raw` from the spans. */
export function totalsSource(hours: { from: Date; to: Date }[], raw: VolumeRange[]): SpanSource {
  // One range with its missing hours left out is one index scan, whatever the number of gaps.
  const gaps: Date[] = [];
  hours.slice(1).forEach((piece, i) => {
    for (let t = hours[i].to.getTime(); t < piece.from.getTime(); t += HOUR) gaps.push(new Date(t));
  });
  const built = { $gte: hours[0].from, $lt: hours[hours.length - 1].to, ...(gaps.length > 0 ? { $nin: gaps } : {}) };
  return {
    collection: 'span_totals',
    from: (filter, need) => {
      const ranges = raw.map((r) => ({ ...filter, time: timeClause(r) }));
      return [
        { $match: { ...filter, time: built } },
        ...(ranges.length > 0
          ? [{ $unionWith: { coll: 'spans', pipeline: [{ $match: ranges.length === 1 ? ranges[0] : { $or: ranges } }, spanAsTotals(need)] } }]
          : []),
      ];
    },
    count: { $sum: '$w' },
    errors: { $sum: { $cond: [ERROR, '$w', 0] } },
    sum: { $sum: '$wd' },
    stored: { $sum: '$n' },
    weight: { $max: '$mw' },
    buckets: { stages: [{ $unwind: '$b' }, { $set: { w: '$b.w' } }], index: '$b.b' },
  };
}

// ----------------------------------------------------------------------------
// Percentiles over totals
// ----------------------------------------------------------------------------

/**
 * PERCENTILES (`p`) and stored spans (`stored`) per `id` over the documents
 * `from` leaves (they carry `q`), as quantilesOfQuanta computes them: the
 * quanta of a group in order with a running count, the value of a rank being
 * the first quantum whose running count is above it. All on the server and in
 * stages that can spill to disk, so any number of groups can be ordered by a
 * percentile and none is collected into one document.
 */
export function quantaPercentilesPipeline(from: Document[], id: unknown): Document[] {
  const ranks = PERCENTILES.map((p) => ({ $multiply: [p, { $subtract: ['$t', 1] }] }));
  const valueAt = (rank: Document): Document => ({ $min: { $cond: [{ $gt: ['$c', rank] }, '$v', null] } });
  return [
    ...from,
    { $project: { _id: 0, g: id ?? { $literal: null }, q: 1 } },
    { $unwind: '$q' },
    { $group: { _id: { g: '$g', q: '$q.q' }, n: { $sum: '$q.n' } } },
    {
      $setWindowFields: {
        partitionBy: '$_id.g',
        sortBy: { '_id.q': 1 },
        output: {
          c: { $sum: '$n', window: { documents: ['unbounded', 'current'] } },
          t: { $sum: '$n', window: { documents: ['unbounded', 'unbounded'] } },
        },
      },
    },
    { $set: { v: quantumValueExpr('$_id.q') } },
    {
      $group: {
        _id: '$_id.g',
        stored: { $first: '$t' },
        ...Object.fromEntries(ranks.flatMap((rank, i) => [
          [`low${i}`, valueAt({ $floor: rank })],
          [`high${i}`, valueAt({ $ceil: rank })],
          [`part${i}`, { $first: { $subtract: [rank, { $floor: rank }] } }],
        ])),
      },
    },
    {
      $project: {
        stored: 1,
        p: PERCENTILES.map((_, i) => ({ $add: [`$low${i}`, { $multiply: [{ $subtract: [`$high${i}`, `$low${i}`] }, `$part${i}`] }] })),
      },
    },
  ];
}
