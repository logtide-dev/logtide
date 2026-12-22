import type { Selectable, Transaction } from 'kysely';
import {
  METRIC_ALERT_MAX_GROUPS,
  METRIC_ALERT_WINDOW_MINUTES,
  metricAlertBreaches,
  SPAN_ALERT_DELAY_MINUTES,
  SPAN_ALERT_MEASURE_LABELS,
  spanAlertAnalyzeQuery,
  spanAlertUnit,
  type MetricAlertWindow,
  type SpanAlertConfig,
  type SpanAlertInstanceContext,
  type SpanAlertMeasure,
} from '@logtide/shared';
import type { SpanAggregateGroup, SpanAggregateOrderBy, SpanAggregateParams } from '@logtide/reservoir';
import { db } from '../../database/connection.js';
import type { AlertRulesTable, Database } from '../../database/types.js';
import { reservoir } from '../../database/reservoir.js';
import { parseAttrFilters } from '../traces/attr-filters.js';
import { parseGroupByParams } from '../traces/span-params.js';
import { breachingGroupsLeftOut, evaluateInstances, loadInstances, metricInstancePayload } from './metric-evaluator.js';
import { withinReadLimit } from './query-limit.js';
import type { AlertEvaluationResult } from './types.js';

/**
 * Span alert rules (alert_type 'span', 1.9): the value source. The per-group
 * lifecycle, the no-data hold, incidents and notifications are the ones of
 * metric rules (metric-evaluator.ts).
 *
 * - Window: whole minutes ending one minute in the past, because a span is
 *   stored when it ends. `[from, end - 1 ms]` over the START of the spans, so a
 *   span on a boundary belongs to exactly one window. A span longer than the
 *   window plus that minute arrives after the last window it belongs to and is
 *   never evaluated (spanAlertMaxDurationMs); neither is one whose sender clock
 *   is off by more than the window.
 * - `count` and `throughput`: no traffic is the value 0. For a grouped rule
 *   that holds for groups the rule knows (an instance) and, on `below`, for
 *   groups that had spans right before the window.
 * - `below` on traffic judges a group only when it had spans before the window
 *   or already has an instance: the count of a group that just appeared covers
 *   a part of the window only.
 * - A group without any span fires such a rule once and is closed with reason
 *   `no_data` after a day without spans (EMPTY_GROUP_MAX_MINUTES). It is judged
 *   again when it is back.
 * - Error rate, average and percentiles: fewer than `minSpans` STORED spans is
 *   no value (no data). Counts and averages are weighted estimates.
 */

const MINUTE_MS = 60_000;
export const SPAN_ALERT_DELAY_MS = SPAN_ALERT_DELAY_MINUTES * MINUTE_MS;

/**
 * Shortest look back for groups that stopped. A 1 minute window would only see
 * a group that stopped during one single run, and one late or failed run would
 * lose it.
 */
const MIN_REFERENCE_MS = 5 * MINUTE_MS;

/**
 * Longest group key in bytes. Keys are part of a btree index (2,704 bytes per
 * entry); one oversized attribute value must not fail the whole rule.
 */
const MAX_GROUP_KEY_BYTES = 2000;

const ORDER_BY: Record<SpanAlertMeasure, SpanAggregateOrderBy> = {
  count: 'count',
  throughput: 'count',
  errorRate: 'errorRate',
  avgMs: 'avgMs',
  p50Ms: 'p50Ms',
  p95Ms: 'p95Ms',
  p99Ms: 'p99Ms',
};

/** end = floor(now to the minute) - 1 minute; from = end - window. The query range is [from, end - 1 ms]. */
export function spanAlertWindowRange(
  window: MetricAlertWindow,
  now: Date
): { from: Date; end: Date; queryTo: Date } {
  const end = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS - SPAN_ALERT_DELAY_MS;
  return {
    from: new Date(end - METRIC_ALERT_WINDOW_MINUTES[window] * MINUTE_MS),
    end: new Date(end),
    queryTo: new Date(end - 1),
  };
}

/**
 * Longest span a rule can see: it ends before the last window that holds its
 * start is read. The preview leaves longer ones out, they are in the storage by then.
 */
export function spanAlertMaxDurationMs(window: MetricAlertWindow): number {
  return METRIC_ALERT_WINDOW_MINUTES[window] * MINUTE_MS + SPAN_ALERT_DELAY_MS;
}

/** Measures where no span means 0 instead of no value; `minSpans` does not apply to them. */
export function isTrafficMeasure(measure: SpanAlertMeasure): boolean {
  return measure === 'count' || measure === 'throughput';
}

/** Sums of fractional weights read 9.999999999999998: never let that cross a threshold. */
function settle(value: number): number {
  return Number(value.toPrecision(12));
}

export type SpanMeasureInput = Pick<
  SpanAggregateGroup,
  'count' | 'errorCount' | 'stored' | 'avgMs' | 'p50Ms' | 'p95Ms' | 'p99Ms'
>;

/**
 * Value of the rule's measure over one window (undefined: no span). The
 * evaluation and the preview both use this function, so they cannot disagree.
 */
export function spanMeasureValue(
  config: Pick<SpanAlertConfig, 'measure' | 'window' | 'minSpans'>,
  spans: SpanMeasureInput | undefined
): number | null {
  const { measure } = config;
  if (measure === 'count') return settle(spans?.count ?? 0);
  if (measure === 'throughput') return settle((spans?.count ?? 0) / METRIC_ALERT_WINDOW_MINUTES[config.window]);
  if (!spans || spans.stored === 0 || spans.stored < config.minSpans) return null;
  if (measure === 'errorRate') return spans.count > 0 ? settle((spans.errorCount / spans.count) * 100) : null;
  const value = spans[measure];
  return Number.isFinite(value) ? settle(value) : null;
}

/**
 * The aggregate query of a rule without its time range and limit: filters as
 * the span routes map them, scoped by the project only, ordered by the measure
 * in the breaching direction.
 */
export function spanAlertQuery(
  projectId: string,
  config: SpanAlertConfig
): Omit<SpanAggregateParams, 'from' | 'to' | 'limit'> {
  const f = config.filters;
  const attr = parseAttrFilters(f.attr, 'span');
  if (!attr.ok) throw new RangeError(attr.error);
  const grouping = parseGroupByParams(config.groupBy);
  if (!grouping.ok) throw new RangeError(grouping.error);
  return {
    projectId,
    // An empty list means no filter.
    serviceName: f.service?.length ? f.service : undefined,
    operationName: f.operation || undefined,
    kind: f.kind?.length ? f.kind : undefined,
    statusCode: f.status?.length ? f.status : undefined,
    attributeFilters: attr.filters.length > 0 ? attr.filters : undefined,
    minDurationMs: f.minDurationMs,
    maxDurationMs: f.maxDurationMs,
    durationComparisons: attr.durationComparisons,
    groupBy: grouping.dimensions,
    orderBy: ORDER_BY[config.measure],
    orderDirection: config.condition === 'below' ? 'asc' : 'desc',
    ...(isTrafficMeasure(config.measure) ? {} : { minStored: config.minSpans }),
  };
}

export interface SpanWindowGroup {
  /** JSON of `values`, so null and the text "(not set)" stay different. */
  groupKey: string;
  values: Array<string | null>;
  /** Group-by param to display value; null reads "(not set)". */
  labels: Record<string, string>;
  value: number | null;
  stored: number;
  estimated: boolean;
  /** A group of a traffic rule that reads 0 because it has no span. */
  empty: boolean;
}

export interface SpanWindowResult {
  groups: SpanWindowGroup[];
  /** More groups exist than the rule evaluates. */
  groupsCapped: boolean;
  partial: false;
  source: string;
  unit: 'spans' | 'spans/min' | '%' | 'ms';
  estimated: boolean;
  stored: number;
  /** False when the project is deleted or not in the organization: nothing was read. */
  projectLive: boolean;
}

/** Text of one group value; NUL cannot be stored in jsonb. */
function displayValue(value: string | null): string {
  return value === null ? '(not set)' : value.split('\u0000').join('');
}

function groupLabels(groupBy: string[], values: Array<string | null>): Record<string, string> {
  return Object.fromEntries(groupBy.map((param, i) => [param, displayValue(values[i] ?? null)]));
}

/**
 * Group values of a stored instance, or null when the instance belongs to an
 * earlier definition of the rule (the group-by was edited): its values mean
 * nothing under the new one, so it is neither queried nor read as 0.
 */
function instanceValues(
  groupBy: string[],
  instance: { group_key: string; labels: Record<string, string> }
): Array<string | null> | null {
  let values: unknown;
  try {
    values = JSON.parse(instance.group_key);
  } catch {
    return null;
  }
  if (!Array.isArray(values) || values.length !== groupBy.length) return null;
  if (!values.every((v): v is string | null => v === null || typeof v === 'string')) return null;
  const expected = groupLabels(groupBy, values);
  const keys = Object.keys(expected);
  if (Object.keys(instance.labels).length !== keys.length) return null;
  return keys.every((k) => instance.labels[k] === expected[k]) ? values : null;
}

async function isProjectLive(rule: { organization_id: string; project_id: string }): Promise<boolean> {
  const row = await db
    .selectFrom('projects')
    .select('id')
    .where('id', '=', rule.project_id)
    .where('organization_id', '=', rule.organization_id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Value of every group the rule has to look at over its last window: the top
 * groups in the breaching direction, the groups that already have an instance
 * and, for `below` on traffic, the groups that stopped but not those that just
 * appeared. One to four queries.
 */
export async function computeSpanWindow(
  rule: { id: string; organization_id: string; project_id: string },
  config: SpanAlertConfig,
  instances: Array<{ group_key: string; labels: Record<string, string> }>,
  now: Date
): Promise<SpanWindowResult> {
  const base = { partial: false as const, source: SPAN_ALERT_MEASURE_LABELS[config.measure], unit: spanAlertUnit(config.measure) };
  if (!(await isProjectLive(rule))) {
    return { ...base, groups: [], groupsCapped: false, estimated: false, stored: 0, projectLive: false };
  }

  const { from, queryTo } = spanAlertWindowRange(config.window, now);
  const query = spanAlertQuery(rule.project_id, config);
  const traffic = isTrafficMeasure(config.measure);
  const groups = new Map<string, SpanWindowGroup>();
  let groupsCapped = false;

  const add = (values: Array<string | null>, spans: SpanAggregateGroup | undefined) => {
    const groupKey = JSON.stringify(values);
    if (groups.has(groupKey)) return;
    if (Buffer.byteLength(groupKey) > MAX_GROUP_KEY_BYTES) {
      groupsCapped = true;
      return;
    }
    groups.set(groupKey, {
      groupKey,
      values,
      labels: groupLabels(config.groupBy, values),
      value: spanMeasureValue(config, spans),
      stored: spans?.stored ?? 0,
      estimated: spans?.estimated ?? false,
      empty: spans === undefined && values.length > 0,
    });
  };

  const top = await reservoir.aggregateSpans({ ...query, from, to: queryTo, limit: METRIC_ALERT_MAX_GROUPS });
  for (const g of top.groups) add(g.values, g);

  if (config.groupBy.length === 0) {
    if (traffic) add([], undefined);
  } else {
    const topCapped = top.totalGroups > top.groups.length;
    if (topCapped) groupsCapped = true;

    const absent = new Map<string, Array<string | null>>();
    const want = (values: Array<string | null>) => {
      const key = JSON.stringify(values);
      if (!groups.has(key)) absent.set(key, values);
    };
    for (const instance of instances) {
      const values = instanceValues(config.groupBy, instance);
      if (values) want(values);
    }

    if (traffic && config.condition === 'below') {
      const lookBack = Math.max(queryTo.getTime() + 1 - from.getTime(), MIN_REFERENCE_MS);
      const earlier = {
        ...query,
        orderBy: 'count' as const,
        orderDirection: 'desc' as const,
        from: new Date(from.getTime() - lookBack),
        to: new Date(from.getTime() - 1),
      };
      const before = await reservoir.aggregateSpans({ ...earlier, limit: METRIC_ALERT_MAX_GROUPS });
      const beforeCapped = before.totalGroups > before.groups.length;
      if (beforeCapped) groupsCapped = true;
      for (const g of before.groups) want(g.values);

      // Breaching groups the rule does not follow yet and that had no span
      // before the window just appeared: their partial count says nothing.
      const judged = new Set([
        ...instances.map((i) => i.group_key),
        ...before.groups.map((g) => JSON.stringify(g.values)),
      ]);
      const appeared = [...groups.values()].filter(
        (g) =>
          !judged.has(g.groupKey) && g.value !== null && metricAlertBreaches(config.condition, g.value, config.threshold)
      );
      if (beforeCapped && appeared.length > 0) {
        const onlyGroups = appeared.map((g) => g.values);
        const named = await reservoir.aggregateSpans({ ...earlier, onlyGroups, limit: onlyGroups.length });
        for (const g of named.groups) judged.add(JSON.stringify(g.values));
      }
      for (const g of appeared) if (!judged.has(g.groupKey)) groups.delete(g.groupKey);
    }

    // When the top list was cut, a group missing from it may still have spans:
    // ask for it by name before calling it stopped. At most 50 instances and
    // 50 earlier groups, the reservoir limit of 100.
    if (topCapped && absent.size > 0) {
      const onlyGroups = [...absent.values()];
      const pinned = await reservoir.aggregateSpans({ ...query, from, to: queryTo, onlyGroups, limit: onlyGroups.length });
      for (const g of pinned.groups) add(g.values, g);
    }
    if (traffic) for (const values of absent.values()) add(values, undefined);
  }

  const list = [...groups.values()];
  return {
    ...base,
    groups: list,
    groupsCapped,
    estimated: list.some((g) => g.estimated),
    stored: list.reduce((sum, g) => sum + g.stored, 0),
    projectLive: true,
  };
}

/** Span part of an instance payload for the window evaluated at `now`. */
export function spanInstanceContext(
  config: SpanAlertConfig,
  projectId: string,
  now: Date,
  sample: { stored: number; estimated: boolean; groupsCapped: boolean }
): SpanAlertInstanceContext {
  const { from, end } = spanAlertWindowRange(config.window, now);
  return {
    measure: config.measure,
    stored: sample.stored,
    estimated: sample.estimated,
    groups_capped: sample.groupsCapped,
    window_from: from.toISOString(),
    window_to: end.toISOString(),
    analyze_query: spanAlertAnalyzeQuery(config, projectId, { from, to: end }),
  };
}

/** The watched item of a span rule: its measure. */
export function spanAlertSource(config: SpanAlertConfig): { queryId: string; source: string; unit: string } {
  return {
    queryId: config.measure,
    source: SPAN_ALERT_MEASURE_LABELS[config.measure],
    unit: spanAlertUnit(config.measure),
  };
}

/**
 * Whether the project of a rule is live. The share lock makes a running
 * deletion and the caller's transaction wait for each other.
 */
export async function lockLiveProject(
  trx: Transaction<Database>,
  rule: { organization_id: string; project_id: string | null }
): Promise<boolean> {
  if (!rule.project_id) return false;
  const row = await trx
    .selectFrom('projects')
    .select('id')
    .where('id', '=', rule.project_id)
    .where('organization_id', '=', rule.organization_id)
    .where('deleted_at', 'is', null)
    .forShare()
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Evaluate one span rule at `now` and apply the instance lifecycle. Throws
 * when the span query fails, with every state untouched. A rule whose project
 * was already deleted has no data; one whose project is deleted while the
 * query runs applies nothing.
 */
export async function evaluateSpanRule(
  rule: Selectable<AlertRulesTable>,
  now: Date
): Promise<AlertEvaluationResult[]> {
  const config = rule.span_config as SpanAlertConfig | null;
  const projectId = rule.project_id;
  if (!config || !projectId) throw new Error('Span rule without span_config or project');

  const instances = await loadInstances(db, rule);
  const window = await withinReadLimit(() => computeSpanWindow({ ...rule, project_id: projectId }, config, instances, now));
  const byKey = new Map(window.groups.map((g) => [g.groupKey, g]));
  const source = spanAlertSource(config);
  const groupsCapped = window.groupsCapped || breachingGroupsLeftOut(config, window.groups, instances);

  return evaluateInstances(
    rule,
    config,
    window,
    now,
    (instance, reason) => {
      const group = byKey.get(instance.groupKey);
      return {
        ...metricInstancePayload(config, source, instance, reason),
        span: spanInstanceContext(config, projectId, now, {
          stored: group?.stored ?? 0,
          estimated: group?.estimated ?? false,
          groupsCapped,
        }),
      };
    },
    window.projectLive ? (trx) => lockLiveProject(trx, rule) : undefined
  );
}
