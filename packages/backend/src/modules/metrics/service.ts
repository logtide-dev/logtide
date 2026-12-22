import { markPartialDay } from '../../utils/date-range.js';
import { startOfUtcDay } from '../../utils/time-buckets.js';
import { reservoir } from '../../database/reservoir.js';
import { projectsService } from '../projects/service.js';
import { metering, recordMetricIngestion } from '../metering/index.js';
import { createSkewTracker, type SkewSummary } from '../ingestion/skew.js';
import { afterWrite, asIngestError, recordNotStored, writeToStorage } from '../ingestion/storage-write.js';
import { storableBatch } from '../ingestion/storable.js';
import { registerHardwareHosts } from '../hardware/registry.js';
import { registerMetricCatalog } from './catalog/registry.js';
import { noteMetricSources } from './sources/registry.js';
import {
  pickAutoInterval,
  intervalSeconds,
  toRateSeries,
  expandAttributeFilters,
  capSeries,
} from './aggregate-options.js';
import { canFoldToDays, readMetricDays } from './query/local-days.js';
import { planDays } from '../../utils/day-plan.js';
import type {
  MetricTimeBucket,
  MetricRecord,
  AggregationInterval,
  MetricAggregationFn,
} from '@logtide/reservoir';

/** Cap on attribute keys used to split a counter into series for `rate`. */
const MAX_RATE_SERIES_KEYS = 10;

/** Result of MetricsService.ingestMetrics. */
export interface IngestMetricsOutcome {
  /** Data points written by the storage engine. */
  stored: number;
  /** Data points that cannot be stored, or were not while the others were. */
  rejected: number;
}

export class MetricsService {
  /** Throws StorageUnavailableError when the whole batch has to be sent again. */
  async ingestMetrics(
    records: MetricRecord[],
    projectId: string,
    organizationId: string,
  ): Promise<IngestMetricsOutcome> {
    try {
      return await this.ingestBatch(records, projectId, organizationId);
    } catch (err) {
      throw asIngestError(err);
    }
  }

  private async ingestBatch(
    received: MetricRecord[],
    projectId: string,
    organizationId: string,
  ): Promise<IngestMetricsOutcome> {
    if (received.length === 0) return { stored: 0, rejected: 0 };

    const scope = { signal: 'metrics' as const, organizationId, projectId };
    const { records: usable, tooDeep } = storableBatch(received);
    let records = usable;
    recordNotStored(scope, tooDeep.length, 'refused');
    if (records.length === 0) return { stored: 0, rejected: tooDeep.length };

    // Clock skew (span-metric-skew): observed on the data point timestamp
    // (r.time), inside the same map as the enrichment above. No PII masking
    // exists on this path, so there is nothing to order against. 24h is a
    // judgement call (see traces/service.ts ingestSpans for the full rationale),
    // not a derivation: the harm here is a metric invisible in dashboard windows.
    const metricSkewTracker = createSkewTracker(Date.now());
    let enriched = records.map((r) => {
      metricSkewTracker.observe(r.time);
      return {
        ...r,
        projectId,
        organizationId,
      };
    });

    const result = await writeToStorage(
      enriched.length,
      scope,
      () => reservoir.ingestMetrics(enriched)
    );
    const outcome = { stored: result.ingested, rejected: tooDeep.length + result.unstored.length };
    if (result.unstored.length > 0) {
      const missing = new Set(result.unstored.map((row) => row.index));
      records = records.filter((_, i) => !missing.has(i));
      enriched = enriched.filter((_, i) => !missing.has(i));
      if (records.length === 0) return outcome;
    }

    afterWrite('Processing of the stored metrics', () =>
      this.processStored(records, enriched, metricSkewTracker.summary(), projectId, organizationId)
    );
    return outcome;
  }

  /** What follows from data points that are stored: `enriched` as they are, `records` without the tenant. */
  private processStored(
    records: MetricRecord[],
    enriched: MetricRecord[],
    metricSkew: SkewSummary | null,
    projectId: string,
    organizationId: string,
  ): void {
    if (metricSkew && organizationId) {
      metering.record({
        type: 'ingestion.metric_timestamp_skew',
        quantity: metricSkew.count,
        organizationId,
        projectId,
        metadata: { maxPastMs: metricSkew.maxPastMs, maxFutureMs: metricSkew.maxFutureMs },
      });
    }

    // Metering: accepted data points only (reservoir result), billed like
    // spans. Deliberately not under the ingestion.* prefix, which is excluded
    // from usage breakdowns and bypasses METERING_ENABLED=false.
    if (organizationId) {
      recordMetricIngestion({ datapointCount: enriched.length, organizationId, projectId, records: enriched });
    }

    // Mark the project as having metrics (debounced, fire-and-forget)
    projectsService.markHasData(projectId, 'metrics').catch(() => {});

    // Hardware health: hosts sending hw.* metrics register themselves
    // (throttled, fire-and-forget, never fails or slows ingestion).
    if (organizationId) {
      void registerHardwareHosts(records, projectId, organizationId);
    }

    // Metric catalog: type, unit and description per (project, name, type)
    // (throttled, fire-and-forget, never fails or slows ingestion).
    void registerMetricCatalog(records, projectId);

    // Metric sources: which host and service sent which metric, behind the
    // Sources pages (in memory here, written in the background).
    noteMetricSources(records, projectId);
  }

  async listMetricNames(projectId: string | string[], from?: Date, to?: Date) {
    return reservoir.getMetricNames({ projectId, from, to });
  }

  async getLabelKeys(projectId: string | string[], metricName: string, from?: Date, to?: Date) {
    return reservoir.getMetricLabelKeys({ projectId, metricName, from, to });
  }

  async getLabelValues(
    projectId: string | string[],
    metricName: string,
    labelKey: string,
    from?: Date,
    to?: Date,
  ) {
    return reservoir.getMetricLabelValues({ projectId, metricName, from, to }, labelKey);
  }

  async queryMetrics(params: {
    projectId: string | string[];
    metricName?: string | string[];
    from: Date;
    to: Date;
    attributes?: Record<string, string>;
    limit?: number;
    offset?: number;
    includeExemplars?: boolean;
  }) {
    return reservoir.queryMetrics({
      projectId: params.projectId,
      metricName: params.metricName,
      from: params.from,
      to: params.to,
      attributes: params.attributes,
      limit: params.limit,
      offset: params.offset,
      includeExemplars: params.includeExemplars,
    });
  }

  async aggregateMetrics(params: {
    projectId: string | string[];
    metricName: string;
    from: Date;
    to: Date;
    interval: AggregationInterval;
    aggregation: MetricAggregationFn;
    groupBy?: string[];
    attributes?: Record<string, string>;
    serviceName?: string;
  }) {
    return reservoir.aggregateMetrics({
      projectId: params.projectId,
      metricName: params.metricName,
      from: params.from,
      to: params.to,
      interval: params.interval,
      aggregation: params.aggregation,
      groupBy: params.groupBy,
      attributes: params.attributes,
      serviceName: params.serviceName,
    });
  }

  /**
   * Explorer aggregate: resolves `auto` intervals, maps `rate` onto `last`,
   * fans out one reservoir call per attribute combination (multi-value filters
   * are one series per value), and caps the number of series.
   */
  async aggregateWithOptions(params: {
    projectId: string | string[];
    metricName: string;
    from: Date;
    to: Date;
    interval: AggregationInterval | 'auto';
    aggregation: MetricAggregationFn | 'rate';
    groupBy?: string[];
    attributes?: Record<string, string[]>;
    serviceName?: string;
    /** For daily buckets: use the days of this zone, where hours can give them. */
    timeZone?: string;
  }) {
    const interval = params.interval === 'auto' ? pickAutoInterval(params.from, params.to) : params.interval;
    const bucketSeconds = intervalSeconds(interval);
    const isRate = params.aggregation === 'rate';
    const aggregation: MetricAggregationFn = isRate ? 'last' : (params.aggregation as MetricAggregationFn);

    const attributes = params.attributes ?? {};
    const combos = expandAttributeFilters(attributes);
    const multiKeys = Object.keys(attributes).filter((k) => attributes[k].length > 1);

    // Rate needs `last` per FULL series. The engines take `last` over every row
    // of a bucket that shares the groupBy labels, so group by every attribute
    // key of the metric (the requested groupBy first) and sum the per-series
    // rates back into the requested groups afterwards.
    let engineGroupBy = params.groupBy;
    if (isRate) {
      const labelKeys = await reservoir.getMetricLabelKeys({
        projectId: params.projectId,
        metricName: params.metricName,
        from: params.from,
        to: params.to,
      });
      const merged = [...(params.groupBy ?? [])];
      for (const k of labelKeys?.keys ?? []) {
        if (!merged.includes(k)) merged.push(k);
      }
      engineGroupBy = merged.length > 0 ? merged.slice(0, MAX_RATE_SERIES_KEYS) : undefined;
    }

    // A rate is a diff of bucket values, not something hours add up to.
    const days = interval === '1d' && !isRate && canFoldToDays(aggregation)
      ? planDays(params.from, params.to, params.timeZone, 'hourly')
      : null;

    const results = await Promise.all(
      combos.map(async (combo) => {
        const read = (bucket: AggregationInterval, fn: MetricAggregationFn) =>
          reservoir.aggregateMetrics({
            projectId: params.projectId,
            metricName: params.metricName,
            from: params.from,
            to: params.to,
            interval: bucket,
            aggregation: fn,
            groupBy: engineGroupBy,
            attributes: Object.keys(combo).length > 0 ? combo : undefined,
            serviceName: params.serviceName,
          });
        const result = days
          ? await readMetricDays(days, aggregation, (fn) => read('1h', fn))
          : await read(interval, aggregation);
        const extra: Record<string, string> = {};
        for (const k of multiKeys) extra[k] = combo[k];
        return { result, extra };
      }),
    );

    let timeseries: MetricTimeBucket[] = [];
    for (const { result, extra } of results) {
      for (const point of result.timeseries ?? []) {
        timeseries.push(multiKeys.length > 0 ? { ...point, labels: { ...(point.labels ?? {}), ...extra } } : point);
      }
    }

    if (isRate) timeseries = toRateSeries(timeseries, bucketSeconds, { groupBy: [...(params.groupBy ?? []), ...multiKeys] });
    const capped = capSeries(timeseries);

    const first = results[0]?.result;
    return {
      ...(first ?? { metricName: params.metricName, metricType: 'gauge' as const }),
      timeseries: interval === '1d'
        ? markPartialDay(
            capped.points,
            params.from,
            days ? days.starts[0] : startOfUtcDay(params.from).getTime(),
            (p) => new Date(p.bucket).getTime(),
          )
        : capped.points,
      interval,
      bucketSeconds,
      ...(interval === '1d' ? { dayZone: days?.zone ?? 'UTC' } : {}),
      seriesTotal: capped.seriesTotal,
      seriesShown: capped.seriesShown,
    };
  }

  async getOverview(params: {
    projectId: string | string[];
    from: Date;
    to: Date;
    serviceName?: string;
  }) {
    return reservoir.getMetricsOverview({
      projectId: params.projectId,
      from: params.from,
      to: params.to,
      serviceName: params.serviceName,
    });
  }
}

export const metricsService = new MetricsService();
