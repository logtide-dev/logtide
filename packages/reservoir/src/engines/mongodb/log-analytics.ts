// ============================================================================
// MongoDB log analytics pipelines (histogram, facets, key discovery,
// sessions; plan S7 to S9, S14)
// ============================================================================
// Pipelines start with a `$match` on project and time (the shared log filter
// where one applies), so they stay on the time-series bucket index; result
// assembly (zero filling, ordering, cursors) is the engine-independent helper
// code.

import type { Document } from 'mongodb';
import { sampleOrderAt, type SampleWindow } from '../../core/log-sample.js';
import { LOG_SAMPLE_MESSAGE_CHARS } from '../../core/constants.js';
import { buildFacet, compareByteOrder, encodeSessionCursor, zeroFillHistogram } from '../../core/aggregation-helpers.js';
import type {
  DiscoverMetadataKeysParams,
  ListSessionsResult,
  LogFacetField,
  LogFacetsResult,
  LogHistogramParams,
  LogHistogramResult,
  LogLevel,
  MetadataKeyOccurrence,
  SessionSummary,
} from '../../core/types.js';
import { resolvedValueExpr, scalarTextExpr } from './json-path.js';
import { toNumber } from './bson-number.js';
import { DISCOVER_DEFAULT_DEPTH, DISCOVER_MAX_KEYS } from '../../core/constants.js';

/**
 * `(bucket start ms, level) -> count` over the filtered logs. Buckets are
 * epoch aligned with integer arithmetic on the millisecond timestamp (never
 * `$dateTrunc`, whose bins align to 2000-01-01).
 */
export function histogramPipeline(filter: Document, bucketMs: number): Document[] {
  const ms = { $toLong: '$time' };
  return [
    { $match: filter },
    { $group: { _id: { b: { $subtract: [ms, { $mod: [ms, bucketMs] }] }, level: '$level' }, n: { $sum: 1 } } },
  ];
}

export interface HistogramRow {
  _id: { b: unknown; level: unknown };
  n: unknown;
}

/** Zero-filled histogram from the grouped rows of histogramPipeline. */
export function assembleHistogram(
  params: Pick<LogHistogramParams, 'from' | 'to' | 'toExclusive' | 'bucketSeconds'>,
  rows: HistogramRow[],
): LogHistogramResult {
  return zeroFillHistogram(
    params,
    rows.map((r) => ({ time: new Date(toNumber(r._id.b)), level: String(r._id.level) as LogLevel, count: toNumber(r.n) })),
  );
}

// ----------------------------------------------------------------------------
// Facets
// ----------------------------------------------------------------------------

/** The hostname facet counts string hostnames from metadata, where ingestion stores them and the filter reads them. */
const HOSTNAME_TEXT: Document = {
  $cond: [{ $eq: [{ $type: '$metadata.hostname' }, 'string'] }, '$metadata.hostname', null],
};

/** Text form one facet field takes for a log; null when the log has none. */
function facetValueExpr(field: LogFacetField): unknown {
  if ('builtin' in field) {
    if (field.builtin === 'level') return '$level';
    if (field.builtin === 'service') return '$service';
    return HOSTNAME_TEXT;
  }
  return scalarTextExpr(resolvedValueExpr('metadata', field.metadata));
}

/**
 * Top `limit` values per field in one pass over the filtered logs: every log
 * yields one `(field index, text)` pair per field, empty and missing texts
 * are dropped, pairs are counted, and each field keeps its `limit` best
 * values (count desc, then value in byte order) plus the total of present
 * values. `$topN` holds only `limit` entries per field, so a high-cardinality
 * key never builds one oversized document. The field index is the literal
 * position in `fields`, never a user string.
 */
/**
 * Facets over a bounded sample (big projects): per project (`scopes`, one
 * $match each) the newest `scanLimit` logs of the window, then every filter,
 * then the newest `sampleSize` of those; several projects are combined with
 * $unionWith and cut to the newest `sampleSize` again. A trailing
 * `{ f: fields.length, v: '1' }` pair counts the sampled logs.
 *
 * Each branch sorts on `time` alone: on the time-series logs collection that
 * runs as a bounded sort, one bucket at a time (about 0.2 s for 100,000 of 5
 * million logs), while adding `id`, or matching several projects with $in,
 * turns it into a blocking sort of the whole window (6 to 18 s). The other
 * engines also break time ties by id, so only logs sharing the exact
 * millisecond at the edge of the sample can differ.
 */
export function facetsPipeline(
  collection: string,
  scopes: Document[],
  filter: Document,
  fields: LogFacetField[],
  limit: number,
  scanLimit: number,
  sampleSize: number,
): Document[] {
  const branch = (scope: Document): Document[] => [
    { $match: scope },
    { $sort: { time: -1 } },
    { $limit: scanLimit },
    { $match: filter },
    { $limit: sampleSize },
  ];
  const sample = scopes.length === 1
    ? branch(scopes[0])
    : [
        ...branch(scopes[0]),
        ...scopes.slice(1).map((scope) => ({ $unionWith: { coll: collection, pipeline: branch(scope) } })),
        { $sort: { time: -1 } },
        { $limit: sampleSize },
      ];
  const pairs = fields.map((field, f) => ({ f: { $literal: f }, v: facetValueExpr(field) }));
  pairs.push({ f: { $literal: fields.length }, v: { $literal: '1' } });
  return [
    ...sample,
    { $project: { _id: 0, kv: pairs } },
    { $unwind: '$kv' },
    { $match: { 'kv.v': { $nin: [null, ''] } } },
    { $group: { _id: { f: '$kv.f', v: '$kv.v' }, count: { $sum: 1 } } },
    {
      $group: {
        _id: '$_id.f',
        total: { $sum: '$count' },
        values: { $topN: { n: limit, sortBy: { count: -1, '_id.v': 1 }, output: { v: '$_id.v', c: '$count' } } },
      },
    },
  ];
}

export interface FacetRow {
  _id: unknown;
  total: unknown;
  values: { v: unknown; c: unknown }[];
}

/** Facets in request order from the rows of facetsPipeline; a field without a row has no values. */
export function assembleFacets(fields: LogFacetField[], rows: FacetRow[], limit: number): LogFacetsResult {
  const byField = new Map<number, FacetRow>();
  for (const row of rows) byField.set(toNumber(row._id), row);
  // The pair after the last field counts the sampled logs.
  const sampleSize = toNumber(byField.get(fields.length)?.total ?? 0);
  return {
    sampleSize,
    facets: fields.map((field, f) => {
      const row = byField.get(f);
      if (!row) return buildFacet(field, [], 0, limit);
      const top = row.values.map((x) => ({ value: String(x.v), count: toNumber(x.c) }));
      return buildFacet(field, top, toNumber(row.total), limit);
    }),
  };
}

// ----------------------------------------------------------------------------
// Log sample
// ----------------------------------------------------------------------------

/** The filter of a log sample: `filter`, inside one of the windows when given. */
export function sampleMatch(filter: Document, windows: SampleWindow[] | undefined): Document {
  if (!windows) return filter;
  return { $and: [filter, { $or: windows.map((w) => ({ time: { $gte: new Date(w.from), $lt: new Date(w.to) } })) }] };
}

/** The `size` matching logs first in the sample order: the id rotated (see log-sample.ts). */
export function samplePipeline(match: Document, size: number, seed: number): Document[] {
  const at = sampleOrderAt(seed);
  return [
    { $match: match },
    {
      $project: {
        _id: 0,
        id: 1,
        time: 1,
        service: 1,
        level: 1,
        message: { $substrCP: ['$message', 0, LOG_SAMPLE_MESSAGE_CHARS] },
        k: { $concat: [{ $substrBytes: ['$id', at, -1] }, { $substrBytes: ['$id', 0, at] }] },
      },
    },
    { $sort: { k: 1 } },
    { $limit: size },
  ];
}

// ----------------------------------------------------------------------------
// Metadata key discovery
// ----------------------------------------------------------------------------

/**
 * Keys of one document field (a log's metadata, a span's attributes), as the shared `countMetadataKeys` counts them:
 * a top-level key whose value is an object contributes `parent.child` per
 * child (one level), any other top-level key contributes itself; each key
 * once per log. Non-object metadata contributes nothing.
 */
export const jsonKeysExpr = (field: 'metadata' | 'attributes' | 'resource_attributes'): Document => ({
  $setUnion: [
    {
      $reduce: {
        input: { $cond: [{ $eq: [{ $type: `$${field}` }, 'object'] }, { $objectToArray: `$${field}` }, []] },
        initialValue: [],
        in: {
          $let: {
            vars: { e: '$$this' },
            in: {
              $concatArrays: [
                '$$value',
                {
                  $cond: [
                    { $eq: [{ $type: '$$e.v' }, 'object'] },
                    { $map: { input: { $objectToArray: '$$e.v' }, as: 'c', in: { $concat: ['$$e.k', '.', '$$c.k'] } } },
                    ['$$e.k'],
                  ],
                },
              ],
            },
          },
        },
      },
    },
  ],
});

/** Dotted paths of the object `input`, from `level` down to `depth` levels. */
function jsonPaths(input: string, level: number, depth: number): Document {
  const entries = { $objectToArray: input };
  const e = `e${level}`;
  if (level >= depth) return { $map: { input: entries, as: e, in: `$$${e}.k` } };
  const child = `c${level}`;
  return {
    $reduce: {
      input: entries,
      initialValue: [],
      in: {
        $let: {
          vars: { [e]: '$$this' },
          in: {
            $concatArrays: [
              '$$value',
              {
                $cond: [
                  { $eq: [{ $type: `$$${e}.v` }, 'object'] },
                  { $map: { input: jsonPaths(`$$${e}.v`, level + 1, depth), as: child, in: { $concat: [`$$${e}.k`, '.', `$$${child}`] } } },
                  [`$$${e}.k`],
                ],
              },
            ],
          },
        },
      },
    },
  };
}

const serviceMatch = (params: DiscoverMetadataKeysParams): Document =>
  params.service === undefined ? {} : { service: { $in: [params.service].flat() } };

/** The distinct keys of one log, to the depth asked for. */
function keysOfLog(params: DiscoverMetadataKeysParams): Document {
  const depth = params.depth ?? DISCOVER_DEFAULT_DEPTH;
  return depth === DISCOVER_DEFAULT_DEPTH
    ? jsonKeysExpr('metadata')
    : { $setUnion: [{ $cond: [{ $eq: [{ $type: '$metadata' }, 'object'] }, jsonPaths('$metadata', 1, depth), []] }] };
}

/**
 * The newest `limit` logs of one project in one range of minutes, as their time
 * and keys. A read of its own per range, and not a `$unionWith` or an `$or` of
 * them: inside a `$unionWith` a time-series collection is read whole.
 */
export function minuteKeysPipeline(
  params: DiscoverMetadataKeysParams,
  projectId: string,
  range: { from: Date; to: Date },
  limit: number,
): Document[] {
  const time = {
    $gte: range.from > params.from ? range.from : params.from,
    ...(range.to > params.to ? { $lte: params.to } : { $lt: range.to }),
  };
  return [
    { $match: { project_id: projectId, time, ...serviceMatch(params) } },
    { $sort: { time: -1 } },
    { $limit: limit },
    { $project: { _id: 0, time: 1, keys: keysOfLog(params) } },
  ];
}

/** Occurrences over the logs, in contract order. */
export function countLogKeys(logs: { keys: string[] }[]): MetadataKeyOccurrence[] {
  const counts = new Map<string, number>();
  for (const { keys } of logs) for (const key of new Set(keys)) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts]
    .map(([key, occurrences]) => ({ key, occurrences }))
    .sort((a, b) => b.occurrences - a.occurrences || compareByteOrder(a.key, b.key))
    .slice(0, DISCOVER_MAX_KEYS);
}

/**
 * Key occurrences over the most recent `sampleSize` logs of the projects in
 * range (newest first by time; see discoverKeysPipeline for why not id), busiest
 * key first, then key byte order, at most DISCOVER_MAX_KEYS keys.
 */
export function discoverKeysPipeline(
  params: DiscoverMetadataKeysParams & { sampleSize: number },
  collection = 'logs',
): Document[] {
  const projects = [...new Set(Array.isArray(params.projectId) ? params.projectId : [params.projectId])];
  // One branch per project sorted on time alone, so the time-series
  // collection sorts bucket by bucket (see facetsPipeline): with id in the
  // sort, or $in over several projects, it sorted the whole window (5 s on 5
  // million logs for a 1,000 log sample).
  const service = serviceMatch(params);
  const branch = (projectId: string): Document[] => [
    { $match: { project_id: projectId, time: { $gte: params.from, $lte: params.to }, ...service } },
    { $sort: { time: -1 } },
    { $limit: params.sampleSize },
  ];
  const sample = projects.length === 1
    ? branch(projects[0])
    : [
        ...branch(projects[0]),
        ...projects.slice(1).map((projectId) => ({ $unionWith: { coll: collection, pipeline: branch(projectId) } })),
        { $sort: { time: -1 } },
        { $limit: params.sampleSize },
      ];
  return [
    ...sample,
    { $project: { _id: 0, keys: keysOfLog(params) } },
    { $unwind: '$keys' },
    { $group: { _id: '$keys', occurrences: { $sum: 1 } } },
    { $sort: { occurrences: -1, _id: 1 } },
    { $limit: DISCOVER_MAX_KEYS },
  ];
}

/** Rows of discoverKeysPipeline as key occurrences, in contract order. */
export function assembleMetadataKeys(rows: { _id: unknown; occurrences: unknown }[]): MetadataKeyOccurrence[] {
  return rows
    .map((r) => ({ key: String(r._id), occurrences: toNumber(r.occurrences) }))
    .sort((a, b) => b.occurrences - a.occurrences || compareByteOrder(a.key, b.key));
}

// ----------------------------------------------------------------------------
// Sessions
// ----------------------------------------------------------------------------

interface SessionScope {
  projectId: string | string[];
  from: Date;
  to: Date;
  service?: string;
}

/**
 * Logs of the project (or projects) in range with a non-empty session id (and
 * the service when given, applied before grouping). Bounded by the
 * project/time bucket index of the time-series collection; no new index on
 * `logs`.
 */
export function sessionMatch(scope: SessionScope): Document {
  const match: Document = {
    project_id: Array.isArray(scope.projectId) ? { $in: scope.projectId } : scope.projectId,
    time: { $gte: scope.from, $lte: scope.to },
    session_id: { $nin: [null, ''] },
  };
  if (scope.service !== undefined) match.service = scope.service;
  return match;
}

/**
 * Sessions grouped by id (byte-order smallest service, first and last event,
 * events, errors = error + critical), strictly after the cursor row, ordered
 * by last event desc then session id, `limit + 1` groups so the caller knows
 * whether another page exists. Dates compare at millisecond precision. With
 * a list of projects the groups are (project, session id) under `_id.s` and
 * `_id.p`, ties on the session id broken by project id; one project reads
 * exactly as before.
 */
export function listSessionsPipeline(
  scope: SessionScope,
  limit: number,
  cursor: { lastEvent: Date; sessionId: string; projectId: string } | null,
): Document[] {
  const multi = Array.isArray(scope.projectId);
  const pipeline: Document[] = [
    { $match: sessionMatch(scope) },
    {
      $group: {
        _id: multi ? { s: '$session_id', p: '$project_id' } : '$session_id',
        service: { $min: '$service' },
        first: { $min: '$time' },
        last: { $max: '$time' },
        eventCount: { $sum: 1 },
        errorCount: { $sum: { $cond: [{ $in: ['$level', ['error', 'critical']] }, 1, 0] } },
      },
    },
  ];
  if (cursor && multi) {
    pipeline.push({
      $match: {
        $or: [
          { last: { $lt: cursor.lastEvent } },
          { last: cursor.lastEvent, '_id.s': { $gt: cursor.sessionId } },
          { last: cursor.lastEvent, '_id.s': cursor.sessionId, '_id.p': { $gt: cursor.projectId } },
        ],
      },
    });
  } else if (cursor) {
    pipeline.push({
      $match: { $or: [{ last: { $lt: cursor.lastEvent } }, { last: cursor.lastEvent, _id: { $gt: cursor.sessionId } }] },
    });
  }
  pipeline.push({ $sort: multi ? { last: -1, '_id.s': 1, '_id.p': 1 } : { last: -1, _id: 1 } }, { $limit: limit + 1 });
  return pipeline;
}

const asDate = (value: unknown): Date => (value instanceof Date ? value : new Date(value as string));

/**
 * One page of sessions from listSessionsPipeline rows; `nextCursor` only when
 * more rows exist. `projectId` is the scope the rows were read for.
 */
export function assembleSessions(rows: Document[], limit: number, projectId: string | string[]): ListSessionsResult {
  const single = Array.isArray(projectId) ? null : projectId;
  const sessions: SessionSummary[] = rows.slice(0, limit).map((r) => ({
    projectId: single ?? String((r._id as { p: unknown }).p),
    sessionId: String(single === null ? (r._id as { s: unknown }).s : r._id),
    service: String(r.service),
    firstEvent: asDate(r.first),
    lastEvent: asDate(r.last),
    eventCount: toNumber(r.eventCount),
    errorCount: toNumber(r.errorCount),
  }));
  if (rows.length <= limit || sessions.length === 0) return { sessions };
  const tail = sessions[sessions.length - 1];
  return { sessions, nextCursor: encodeSessionCursor(tail.lastEvent, tail.sessionId, tail.projectId) };
}
