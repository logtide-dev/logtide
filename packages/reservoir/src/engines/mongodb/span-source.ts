// ============================================================================
// What the span analytics pipelines read: spans, or hourly totals plus spans
// ============================================================================
// The pipelines of apm-queries.ts start with the groups of a SpanSource.
// RAW_SPANS groups the spans. totalsSource groups the hourly documents of
// span-totals.ts for the hours they answer for and the spans of the rest of the
// range, each with its own sums, and adds the two up: order, limits and
// everything after the groups have one implementation. Percentiles are the one
// difference: `$percentile` has no weights, so over totals they come from the
// stored quanta (quanta.ts).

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

/** The index of `spans` on project, time and span id: the span list, the edges of the totals and their self check. */
export const SPAN_TIME_INDEX = 'idx_span_time_id';

/** The sums of a group: weighted count, errors and durations, stored spans, largest weight. */
export type SpanMeasure = 'count' | 'errors' | 'sum' | 'stored' | 'weight';

export interface SpanGrouping {
  /** The group key, over the fields of a span. `bucket` is the latency bucket index, when `buckets` is set. */
  id: (bucket: Document | string) => unknown;
  buckets?: boolean;
  /** Name in the rows and measure of every sum. */
  sums: Record<string, SpanMeasure>;
  /** Further accumulators, over spans only. */
  extra?: Document;
  /** Stages between the filter and the group, over the fields of a span. */
  before?: Document[];
}

export interface SpanSource {
  collection: 'spans' | 'span_totals';
  /** The stages that filter (buildSpanFilter, entrySpanMatch, with a `time` range) and group. */
  grouped(filter: Document, grouping: SpanGrouping): Document[];
  /** The stages that leave a document when anything matches the filter. */
  any(filter: Document): Document[];
}

/** A source with hourly totals, which can also read the quanta of the groups. */
export interface TotalsSource extends SpanSource {
  /**
   * The quanta of the groups `id`: rows of the totals (`g` the key, `q` the
   * encoded quanta) and, when part of the range is not built, rows of the spans
   * (`_id.g` the key, `_id.ms` a duration in whole milliseconds, `n` its spans).
   * The quantum of those is taken in QuantaSums: as an expression it cost the
   * server three times the grouping itself.
   */
  quanta(filter: Document, id: unknown, before: Document[]): { totals: Document[]; spans: Document[] | null };
}

const ERROR: Document = { $eq: ['$status_code', 'ERROR'] };

type Accumulators = Record<SpanMeasure, Document>;

const OF_SPANS: Accumulators = {
  count: { $sum: sampleWeightExpr() },
  errors: { $sum: { $cond: [ERROR, sampleWeightExpr(), 0] } },
  sum: { $sum: { $multiply: [sampleWeightExpr(), '$duration_ms'] } },
  stored: { $sum: 1 },
  weight: { $max: sampleWeightExpr() },
};

const OF_TOTALS: Accumulators = {
  count: { $sum: '$w' },
  errors: { $sum: { $cond: [ERROR, '$w', 0] } },
  sum: { $sum: '$wd' },
  stored: { $sum: '$n' },
  weight: { $max: '$mw' },
};

const accumulate = (sums: SpanGrouping['sums'], of: Accumulators): Document =>
  Object.fromEntries(Object.entries(sums).map(([name, measure]) => [name, of[measure]]));

const groupSpans = (filter: Document, { id, sums, extra, before }: SpanGrouping): Document[] => [
  { $match: filter },
  ...(before ?? []),
  { $group: { _id: id(bucketIndexExpr()), ...accumulate(sums, OF_SPANS), ...extra } },
];

export const RAW_SPANS: SpanSource = {
  collection: 'spans',
  grouped: groupSpans,
  any: (filter) => [{ $match: filter }, { $limit: 1 }],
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

/** The dimension fields of a totals document. The root flag keeps the field of the spans: null for a root, '-' for any other. */
const TOTALS_DIMENSIONS: Document = {
  project_id: '$project_id',
  service_name: { $ifNull: ['$service_name', null] },
  operation_name: { $ifNull: ['$operation_name', null] },
  kind: { $ifNull: ['$kind', null] },
  status_code: { $ifNull: ['$status_code', null] },
  parent_span_id: { $cond: [{ $in: [{ $ifNull: ['$parent_span_id', ''] }, ['']] }, null, '-'] },
};

const HOUR_OF_SPAN: Document = { $dateTrunc: { date: '$time', unit: 'hour' } };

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
        _id: { ...TOTALS_DIMENSIONS, time: HOUR_OF_SPAN, b: bucketIndexExpr(), q: durationQuantumExpr() },
        n: { $sum: 1 },
        w: { $sum: sampleWeightExpr() },
        wd: OF_SPANS.sum,
        mw: { $max: sampleWeightExpr() },
        t: { $sum: { $subtract: ['$time', HOUR_OF_SPAN] } },
      },
    },
    {
      $group: {
        _id: Object.fromEntries([...dimensions, 'time'].map((name) => [name, `$_id.${name}`])),
        n: { $sum: '$n' },
        w: { $sum: '$w' },
        wd: { $sum: '$wd' },
        mw: { $max: '$mw' },
        t: { $sum: '$t' },
        q: { $push: { b: '$_id.b', q: '$_id.q', n: '$n', w: '$w' } },
      },
    },
  ];
}

const HOUR = 3_600_000;

const timeClause = (r: VolumeRange): Document => ({ [r.fromExclusive ? '$gt' : '$gte']: r.from, [r.toExclusive ? '$lt' : '$lte']: r.to });

/** Reads the whole hours of `hours` (half-open, ascending, not empty) from the totals and the ranges of `raw` from the spans. */
export function totalsSource(hours: { from: Date; to: Date }[], raw: VolumeRange[]): TotalsSource {
  // One range with its missing hours left out is one index scan, whatever the number of gaps.
  const gaps: Date[] = [];
  hours.slice(1).forEach((piece, i) => {
    for (let t = hours[i].to.getTime(); t < piece.from.getTime(); t += HOUR) gaps.push(new Date(t));
  });
  const built = { $gte: hours[0].from, $lt: hours[hours.length - 1].to, ...(gaps.length > 0 ? { $nin: gaps } : {}) };
  const ofTotals = (filter: Document): Document => ({ $match: { ...filter, time: built } });
  const ofSpans = (filter: Document): Document | null => {
    const ranges = raw.map((r) => ({ ...filter, time: timeClause(r) }));
    if (ranges.length === 0) return null;
    return ranges.length === 1 ? ranges[0] : { $or: ranges };
  };
  return {
    collection: 'span_totals',
    grouped: (filter, grouping) => {
      const { id, buckets, sums, before } = grouping;
      const rest = ofSpans(filter);
      const addUp = Object.entries(sums).map(([name, measure]) => [name, { [measure === 'weight' ? '$max' : '$sum']: `$${name}` }]);
      return [
        ofTotals(filter),
        ...(before ?? []),
        ...(buckets ? [{ $unwind: '$b' }, { $set: { w: '$b.w' } }] : []),
        { $group: { _id: id('$b.b'), ...accumulate(sums, OF_TOTALS) } },
        ...(rest
          ? [
            { $unionWith: { coll: 'spans', pipeline: groupSpans(rest, { ...grouping, extra: undefined }) } },
            { $group: { _id: '$_id', ...Object.fromEntries(addUp) } },
          ]
          : []),
      ];
    },
    any: (filter) => {
      const rest = ofSpans(filter);
      return [
        ofTotals(filter),
        { $limit: 1 },
        ...(rest ? [{ $unionWith: { coll: 'spans', pipeline: [{ $match: rest }, { $limit: 1 }] } }, { $limit: 1 }] : []),
      ];
    },
    quanta: (filter, id, before) => {
      const rest = ofSpans(filter);
      // A constant key has to be a literal in $project.
      const g = id ?? { $literal: null };
      return {
        totals: [ofTotals(filter), ...before, { $project: { _id: 0, g, q: 1 } }],
        spans: rest ? [{ $match: rest }, ...before, { $group: { _id: { g, ms: { $max: [0, { $floor: '$duration_ms' }] } }, n: { $sum: 1 } } }] : null,
      };
    },
  };
}
