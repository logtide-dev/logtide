import { dayIndex, timeSeriesBucketSeconds, type ZonedDays } from '@logtide/shared';
import { planDays } from '../../utils/day-plan.js';
import type {
  SpanAggregateGroup,
  SpanAggregateOrderBy,
  SpanAttributeKey,
  SpanDurationRank,
  SpanGroupDimension,
  SpanHeatmap,
} from '@logtide/reservoir';
import { reservoir } from '../../database/reservoir.js';
import type { SpanScope } from './span-params.js';
import type { SpanRecord } from './service.js';

/** A span of the list: the stored record without the heavy `events` and `links`. */
export type SpanListItem = Omit<SpanRecord, 'events' | 'links'>;

export interface SpanSearchQuery extends SpanScope {
  sortBy?: 'start_time' | 'duration';
  sortOrder?: 'asc' | 'desc';
  limit: number;
  offset: number;
}

export interface SpanAggregateQuery extends SpanScope {
  groupBy: SpanGroupDimension[];
  orderBy?: SpanAggregateOrderBy;
  limit?: number;
  series?: boolean;
}

export interface SpanAggregateSeriesPointBody {
  time: string;
  count: number;
  errorCount: number;
  errorRate: number;
  /** Spans stored in the bucket, whatever their weight. */
  stored: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

export interface SpanAggregateGroupBody extends Omit<SpanAggregateGroup, 'series'> {
  errorRate: number;
  series?: SpanAggregateSeriesPointBody[];
}

export interface SpanAggregateBody {
  groups: SpanAggregateGroupBody[];
  totalGroups: number;
  percentiles: 'exact' | 'approximate';
  /** Whether a returned group counts sampled spans: its counts are estimates. */
  estimated: boolean;
  bucketSeconds: number | null;
  /** Daily series only. */
  dayZone?: string;
}

export interface SpanHeatmapBody {
  bounds: SpanHeatmap['bounds'];
  cells: Array<{ time: string; bucket: number; count: number; errorCount: number }>;
  /** Whether a cell counts sampled spans. */
  estimated: boolean;
  bucketSeconds: number;
  /** Daily columns only: the zone whose days they are. */
  dayZone?: string;
  /** Starts of those days when they are not UTC days, which are not all as long. */
  starts?: string[];
}

const rate = (errors: number, count: number) => (count > 0 ? errors / count : 0);

/** The filters every span query takes, in the reservoir's names. No organization id on purpose. */
function filterParams(scope: SpanScope) {
  return {
    projectId: scope.projectId,
    serviceName: scope.service,
    operationName: scope.operation,
    kind: scope.kind,
    statusCode: scope.status,
    attributeFilters: scope.attributeFilters,
    minDurationMs: scope.minDurationMs,
    maxDurationMs: scope.maxDurationMs,
    durationComparisons: scope.durationComparisons,
    from: scope.from,
    to: scope.to,
  };
}

function toListItem(s: Awaited<ReturnType<typeof reservoir.querySpans>>['spans'][number]): SpanListItem {
  return {
    span_id: s.spanId,
    trace_id: s.traceId,
    project_id: s.projectId,
    parent_span_id: s.parentSpanId ?? null,
    service_name: s.serviceName,
    operation_name: s.operationName,
    start_time: s.startTime,
    end_time: s.endTime,
    duration_ms: s.durationMs,
    kind: s.kind ?? null,
    status_code: s.statusCode ?? null,
    status_message: s.statusMessage ?? null,
    attributes: s.attributes ?? null,
    resource_attributes: s.resourceAttributes ?? null,
    scope_name: s.scopeName ?? null,
    scope_version: s.scopeVersion ?? null,
  };
}

/** Hourly cells added up into the days of a zone. */
function foldHeatmapDays(days: ZonedDays, cells: SpanHeatmapBody['cells']): SpanHeatmapBody['cells'] {
  const out = new Map<string, SpanHeatmapBody['cells'][number]>();
  for (const cell of cells) {
    const day = dayIndex(days.starts, Date.parse(cell.time));
    if (day < 0) continue;
    const key = `${day}:${cell.bucket}`;
    const sum = out.get(key);
    if (sum) {
      sum.count += cell.count;
      sum.errorCount += cell.errorCount;
    } else {
      out.set(key, { ...cell, time: new Date(days.starts[day]).toISOString() });
    }
  }
  return [...out.values()];
}

export class SpansService {
  async search(query: SpanSearchQuery): Promise<{ spans: SpanListItem[]; total: number }> {
    const result = await reservoir.querySpans({
      ...filterParams(query),
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
      limit: query.limit,
      offset: query.offset,
      // toListItem drops them: do not read the two biggest columns for it.
      omitEventsAndLinks: true,
    });
    return { spans: result.spans.map(toListItem), total: result.total };
  }

  async aggregate(query: SpanAggregateQuery): Promise<SpanAggregateBody> {
    const bucketSeconds = query.series
      ? timeSeriesBucketSeconds(query.to.getTime() - query.from.getTime())
      : null;
    const result = await reservoir.aggregateSpans({
      ...filterParams(query),
      groupBy: query.groupBy,
      orderBy: query.orderBy,
      limit: query.limit,
      ...(bucketSeconds !== null ? { bucketSeconds } : {}),
    });
    return {
      groups: result.groups.map(({ series, ...group }) => ({
        ...group,
        errorRate: rate(group.errorCount, group.count),
        ...(series
          ? {
              series: series.map((p) => ({
                time: p.time.toISOString(),
                count: p.count,
                errorCount: p.errorCount,
                errorRate: rate(p.errorCount, p.count),
                stored: p.stored,
                avgMs: p.avgMs,
                p50Ms: p.p50Ms,
                p95Ms: p.p95Ms,
                p99Ms: p.p99Ms,
              })),
            }
          : {}),
      })),
      totalGroups: result.totalGroups,
      percentiles: result.percentiles,
      estimated: result.estimated,
      bucketSeconds,
      // Percentiles of hours do not add up to percentiles of a day: daily series stay in UTC.
      ...(bucketSeconds === 86400 ? { dayZone: 'UTC' } : {}),
    };
  }

  /** Daily columns are the days of `timeZone` when hourly counts can give them, else UTC days. */
  async heatmap(scope: SpanScope, timeZone?: string): Promise<SpanHeatmapBody> {
    const bucketSeconds = timeSeriesBucketSeconds(scope.to.getTime() - scope.from.getTime());
    const daily = bucketSeconds === 86400;
    const days = daily ? planDays(scope.from, scope.to, timeZone, 'hourly') : null;
    const result = await reservoir.getSpanHeatmap({
      ...filterParams(scope),
      bucketSeconds: days ? days.stepSeconds : bucketSeconds,
    });
    const cells = result.cells.map((c) => ({
      time: c.time.toISOString(),
      bucket: c.bucket,
      count: c.count,
      errorCount: c.errorCount,
    }));
    return {
      bounds: result.bounds,
      cells: days ? foldHeatmapDays(days, cells) : cells,
      estimated: result.estimated,
      bucketSeconds,
      ...(daily ? { dayZone: days?.zone ?? 'UTC' } : {}),
      ...(days ? { starts: days.starts.map((start) => new Date(start).toISOString()) } : {}),
    };
  }

  async attributeKeys(params: {
    projectId: string | string[];
    from: Date;
    to: Date;
    service?: string;
    limit?: number;
  }): Promise<SpanAttributeKey[]> {
    return reservoir.getSpanAttributeKeys({
      projectId: params.projectId,
      from: params.from,
      to: params.to,
      serviceName: params.service || undefined,
      limit: params.limit,
    });
  }

  async rank(params: {
    projectId: string | string[];
    service: string;
    operation: string;
    durationMs: number;
    from: Date;
    to: Date;
  }): Promise<SpanDurationRank> {
    return reservoir.getSpanDurationRank({
      projectId: params.projectId,
      serviceName: params.service,
      operationName: params.operation,
      durationMs: params.durationMs,
      from: params.from,
      to: params.to,
    });
  }
}

export const spansService = new SpansService();
