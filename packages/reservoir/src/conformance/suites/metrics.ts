// Metric label conformance: attribute keys are literal keys, dots included
// (`http.request.method`, the OTel norm), for where filters, group by and
// label values alike; a nested object with the same dotted name is not that
// label. Buckets are epoch aligned. Engines order rows and label values
// freely, so results compare sorted.

import { describe, expect, it } from 'vitest';
import { metricAttrLabel, type MetricAggregateParams, type MetricAggregationFn, type MetricAttrFilter, type MetricAttrRef, type MetricSourceSeriesParams, type MetricSourcesParams } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { GRID_G1, GRID_G2, METRIC_CPU, METRIC_GRID_LATENCY, METRIC_LATENCY, METRIC_QUEUE, METRIC_REQUESTS, minutes, PROJECT_A, PROJECT_B, PROJECT_C, PROJECT_E, WINDOW } from '../corpus.js';

const METHOD = 'http.request.method';
const ADDRESS = 'server.address';

const at = (n: number): string => minutes(n).toISOString();

export function describeMetricsConformance(ctx: ConformanceContext): void {
  describe('metrics', () => {
    const series = async (aggregation: MetricAggregationFn, extra: Partial<MetricAggregateParams>): Promise<string[]> => {
      const { timeseries } = await ctx.subject().aggregateMetrics({
        projectId: PROJECT_A,
        metricName: METRIC_REQUESTS,
        metricType: 'sum',
        from: WINDOW.from,
        to: WINDOW.to,
        interval: '15m',
        aggregation,
        ...extra,
      });
      return timeseries
        .map((b) => [new Date(b.bucket).toISOString(), ...(extra.groupBy ?? []).map((k) => b.labels?.[k] ?? 'NO LABEL'), b.value].join(' '))
        .sort();
    };

    it('MT01 group by a dotted label key', async () => {
      expect(await series('sum', { groupBy: [METHOD] })).toEqual([
        `${at(0)}  100`,
        `${at(0)} GET 17`,
        `${at(0)} POST 5`,
        `${at(15)} GET 3`,
      ]);
    });

    it('MT02 a where filter on a dotted label key', async () => {
      expect(await series('sum', { attributes: { [METHOD]: 'GET' } })).toEqual([`${at(0)} 17`, `${at(15)} 3`]);
    });

    it('MT03 group by two dotted label keys', async () => {
      expect(await series('sum', { groupBy: [METHOD, ADDRESS] })).toEqual([
        `${at(0)}   100`,
        `${at(0)} GET api-1 10`,
        `${at(0)} GET api-2 7`,
        `${at(0)} POST api-1 5`,
        `${at(15)} GET api-1 3`,
      ]);
    });

    it('MT04 a where filter and a group by together', async () => {
      expect(await series('count', { attributes: { [ADDRESS]: 'api-1' }, groupBy: [METHOD] })).toEqual([
        `${at(0)} GET 1`,
        `${at(0)} POST 1`,
        `${at(15)} GET 1`,
      ]);
    });

    it('MT05 label values of a dotted key', async () => {
      const values = async (key: string) =>
        [...((await ctx.subject().getMetricLabelValues({ projectId: PROJECT_A, metricName: METRIC_REQUESTS, ...WINDOW }, key)).values ?? [])].sort();
      expect(await values(METHOD)).toEqual(['GET', 'POST']);
      expect(await values(ADDRESS)).toEqual(['api-1', 'api-2']);
    });

    it('MT06 raw points filtered by a dotted label key', async () => {
      const { metrics, total } = await ctx.subject().queryMetrics({
        projectId: PROJECT_A,
        metricName: METRIC_REQUESTS,
        ...WINDOW,
        attributes: { [ADDRESS]: 'api-2' },
      });
      expect(metrics.map((m) => `${new Date(m.time).toISOString()} ${m.value}`)).toEqual([`${at(3)} 7`]);
      expect(total).toBe(1);
    });

    describeMetricAttrConformance(ctx);
    describeMetricHistogramConformance(ctx);
  });
}

// ----------------------------------------------------------------------------
// 1.8 histogram aggregations (MT26+)
// ----------------------------------------------------------------------------
// Rulings pinned here: the pick of a bucket (per group) is its latest point
// with explicit buckets; hist_last returns it, hist_sum adds up bucket_counts
// element-wise, sum and count over the pick's merge class: the points whose
// explicit_bounds are IDENTICAL to the pick's (same length with other values
// is another class and is skipped, like any other length), and takes the
// pick's bounds. Points
// without histogram_data or without explicit buckets are ignored; a group
// with none of them has no row. value = count. Corpus rows: HISTOGRAM_ROWS.

function describeMetricHistogramConformance(ctx: ConformanceContext): void {
  /** `<bucket> <label>... <value> [bounds] [counts] <sum> <count>` lines, sorted. */
  const hist = async (aggregation: 'hist_last' | 'hist_sum', extra: Partial<MetricAggregateParams> = {}): Promise<string[]> => {
    const { timeseries } = await ctx.subject().aggregateMetrics({
      projectId: PROJECT_E,
      metricName: METRIC_LATENCY,
      from: WINDOW.from,
      to: WINDOW.to,
      interval: '15m',
      aggregation,
      ...extra,
    });
    const labelKeys = [...(extra.groupBy ?? []), ...(extra.groupByAttrs ?? []).map(metricAttrLabel)];
    return timeseries.map((b) => {
      const h = b.histogram;
      expect(h, 'histogram of every bucket').toBeDefined();
      return [
        new Date(b.bucket).toISOString(),
        ...labelKeys.map((k) => b.labels?.[k]),
        Number(b.value),
        `[${h!.bounds.map(Number).join(',')}]`,
        `[${h!.counts.map(Number).join(',')}]`,
        Number(h!.sum),
        Number(h!.count),
      ].join(' ');
    }).sort();
  };

  it('MT26 hist_last: the latest point with buckets of each bucket', async () => {
    expect(await hist('hist_last')).toEqual(sorted([
      `${at(0)} 4 [10,100] [1,2,1] 200 4`,
      `${at(15)} 2 [20,200] [1,1,0] 60 2`,
      `${at(30)} 10 [10,100] [4,4,2] 600 10`,
    ]));
  });

  it('MT27 hist_sum: element-wise sum over the merge class of the latest point', async () => {
    expect(await hist('hist_sum')).toEqual(sorted([
      // HB2 (other length) and HA5 (same length, bounds [10,50]) skipped.
      `${at(0)} 15 [10,100] [4,8,3] 700 15`,
      // The latest points (HB5, HB6) have bounds [20,200]: HA3 and HB4
      // ([10,100], same length) are not added in.
      `${at(15)} 5 [20,200] [1,3,1] 360 5`,
      `${at(30)} 10 [10,100] [4,4,2] 600 10`,
    ]));
  });

  it('MT28 hist_last and hist_sum per group', async () => {
    expect(await hist('hist_last', { groupBy: ['http.route'] })).toEqual(sorted([
      `${at(0)} /a 6 [10,100] [2,3,1] 300 6`,
      `${at(0)} /b 4 [10,100] [1,2,1] 200 4`,
      `${at(15)} /a 8 [10,100] [3,4,1] 400 8`,
      `${at(15)} /b 2 [20,200] [1,1,0] 60 2`,
      `${at(30)} /a 10 [10,100] [4,4,2] 600 10`,
    ]));
    expect(await hist('hist_sum', { groupBy: ['http.route'] })).toEqual(sorted([
      // HA5 has three counts like HA1 / HA2 but bounds [10,50]: skipped.
      `${at(0)} /a 9 [10,100] [3,5,1] 350 9`,
      `${at(0)} /b 6 [10,100] [1,3,2] 350 6`,
      `${at(15)} /a 8 [10,100] [3,4,1] 400 8`,
      `${at(15)} /b 5 [20,200] [1,3,1] 360 5`,
      `${at(30)} /a 10 [10,100] [4,4,2] 600 10`,
    ]));
  });

  it('MT29 histograms with attribute groups, filters and hourly buckets', async () => {
    // Hourly and ungrouped: never served from a rollup.
    expect(await hist('hist_last', { interval: '1h' })).toEqual([`${at(0)} 10 [10,100] [4,4,2] 600 10`]);
    expect(await hist('hist_last', { interval: '1h', groupByAttrs: [res('service.name')] })).toEqual(sorted([
      `${at(0)} api 10 [10,100] [4,4,2] 600 10`,
      `${at(0)} web 2 [20,200] [1,1,0] 60 2`,
    ]));
    expect(await hist('hist_sum', { interval: '1h', filters: [f(met('http.route'), 'eq', '/b')] })).toEqual([
      `${at(0)} 5 [20,200] [1,3,1] 360 5`,
    ]);
    // Before HB5: the latest /b point is HB4, class [10,100] (HB1, HB3, HB4).
    expect(await hist('hist_sum', { interval: '1h', to: minutes(20.5), filters: [f(met('http.route'), 'eq', '/b')] })).toEqual([
      `${at(0)} 11 [10,100] [1,3,7] 1250 11`,
    ]);
    // Only HB2 (four buckets) in its own 5m bucket: its bounds are the pick.
    expect(await hist('hist_sum', { interval: '5m', from: minutes(6), to: minutes(8), groupByAttrs: [res('service.name')] })).toEqual([
      `${at(5)} web 4 [10,100,1000] [1,1,1,1] 2000 4`,
    ]);
    // Only points without explicit buckets: no rows.
    expect(await hist('hist_sum', { from: minutes(12), to: minutes(14) })).toEqual([]);
  });

  it('MT30 same length, different bounds: separate merge classes, the latest one wins', async () => {
    // HA1 [10,100] (t1), HB1 [10,100] (t2), HA5 [10,50] (t3): HA5 is the
    // latest, so its class alone is returned, not a positional sum.
    expect(await hist('hist_sum', { interval: '5m', from: minutes(0), to: minutes(4) })).toEqual([
      `${at(0)} 5 [10,50] [5,0,0] 20 5`,
    ]);
    expect(await hist('hist_last', { interval: '5m', from: minutes(0), to: minutes(4) })).toEqual([
      `${at(0)} 5 [10,50] [5,0,0] 20 5`,
    ]);
    // Per group the classes are separate per series.
    expect(await hist('hist_sum', { interval: '5m', from: minutes(0), to: minutes(4), groupBy: ['http.route'] })).toEqual(sorted([
      `${at(0)} /a 5 [10,50] [5,0,0] 20 5`,
      `${at(0)} /b 2 [10,100] [0,1,1] 150 2`,
    ]));
    // Before HA5: HA1 and HB1 share their bounds and add up.
    expect(await hist('hist_sum', { interval: '5m', from: minutes(0), to: minutes(2.5) })).toEqual([
      `${at(0)} 5 [10,100] [1,3,1] 200 5`,
    ]);
    // HB5 and HB6 alone ([20,200]) add up; HB4 before them ([10,100]) does not.
    expect(await hist('hist_sum', { interval: '5m', from: minutes(20), to: minutes(23) })).toEqual([
      `${at(20)} 5 [20,200] [1,3,1] 360 5`,
    ]);
  });

  // Grid points (HistogramData.grid, no explicit_bounds) mixed with explicit
  // bounds points. Corpus rows: GRID_HISTOGRAM_ROWS. Lines end with the grid
  // id of the returned class ('-' for explicit bounds, whose grid is unset).
  const gridHist = async (aggregation: 'hist_last' | 'hist_sum', extra: Partial<MetricAggregateParams> = {}): Promise<string[]> => {
    const { timeseries } = await ctx.subject().aggregateMetrics({
      projectId: PROJECT_E,
      metricName: METRIC_GRID_LATENCY,
      from: WINDOW.from,
      to: WINDOW.to,
      interval: '5m',
      aggregation,
      ...extra,
    });
    const labelKeys = extra.groupBy ?? [];
    return timeseries.map((b) => {
      const h = b.histogram;
      expect(h, 'histogram of every bucket').toBeDefined();
      return [
        new Date(b.bucket).toISOString(),
        ...labelKeys.map((k) => b.labels?.[k]),
        Number(b.value),
        `[${h!.bounds.map(Number).join(',')}]`,
        `[${h!.counts.map(Number).join(',')}]`,
        Number(h!.sum),
        Number(h!.count),
        h!.grid ?? '-',
      ].join(' ');
    }).sort();
  };

  it('MT32 grid points: the grid id is the merge class key, returned with empty bounds', async () => {
    expect(await gridHist('hist_last')).toEqual(sorted([
      `${at(0)} 5 [] [0,1,4] 50 5 ${GRID_G1}`,
      // GN1 (empty grid id, no bounds) is ignored: GB3 is the latest point.
      `${at(5)} 1 [10,100] [0,0,1] 500 1 -`,
      `${at(10)} 2 [] [0,0,2] 40 2 ${GRID_G1}`,
      `${at(15)} 1 [] [1,0,0] 1 1 ${GRID_G1}`,
    ]));
    expect(await gridHist('hist_sum')).toEqual(sorted([
      // GA1 + GA2 (g1); GB1 (explicit [10,100], same length) is not added.
      `${at(0)} 8 [] [1,3,4] 60 8 ${GRID_G1}`,
      // GB3 (explicit) is the pick: GB2 (g1) and GA3 (g2) are skipped.
      `${at(5)} 1 [10,100] [0,0,1] 500 1 -`,
      // GA5 + GB4 (g1, three counts); GA4 (g1, four counts) is another class.
      `${at(10)} 3 [] [0,1,2] 45 3 ${GRID_G1}`,
      // GB5 has a grid and explicit_bounds: the grid wins, it adds to GA6.
      `${at(15)} 4 [] [4,0,0] 4 4 ${GRID_G1}`,
    ]));
  });

  it('MT33 grid and explicit-bounds points per group and across classes', async () => {
    expect(await gridHist('hist_sum', { groupBy: ['http.route'] })).toEqual(sorted([
      `${at(0)} /a 8 [] [1,3,4] 60 8 ${GRID_G1}`,
      `${at(0)} /b 3 [10,100] [1,1,1] 100 3 -`,
      `${at(5)} /a 3 [] [1,1,1] 30 3 ${GRID_G2}`,
      `${at(5)} /b 1 [10,100] [0,0,1] 500 1 -`,
      `${at(10)} /a 1 [] [0,1,0] 5 1 ${GRID_G1}`,
      `${at(10)} /b 2 [] [0,0,2] 40 2 ${GRID_G1}`,
      `${at(15)} /a 1 [] [1,0,0] 1 1 ${GRID_G1}`,
      `${at(15)} /b 3 [] [3,0,0] 3 3 ${GRID_G1}`,
    ]));
    const b = [f(met('http.route'), 'eq', '/b')];
    // Hourly, /b only. Up to GB2 the latest point is a grid point: its class
    // alone (GB1 has explicit bounds).
    expect(await gridHist('hist_sum', { interval: '1h', to: minutes(6.5), filters: b })).toEqual([
      `${at(0)} 2 [] [2,0,0] 4 2 ${GRID_G1}`,
    ]);
    // Up to GB3 the latest point has explicit bounds: GB1 + GB3, GB2 skipped.
    expect(await gridHist('hist_sum', { interval: '1h', to: minutes(8.5), filters: b })).toEqual([
      `${at(0)} 4 [10,100] [1,1,2] 600 4 -`,
    ]);
    expect(await gridHist('hist_last', { interval: '1h', to: minutes(6.5), filters: b })).toEqual([
      `${at(0)} 2 [] [2,0,0] 4 2 ${GRID_G1}`,
    ]);
  });
}

// ----------------------------------------------------------------------------
// 1.8 attribute refs, filters, label discovery, names and sources (MT07+)
// ----------------------------------------------------------------------------
// Rulings pinned here: keys are literal (dots included); the text form of a
// value is the string itself, or the JSON scalar of a number or boolean
// (8 -> "8", true -> "true"); null counts as a missing key; objects and
// arrays exist but have no text; neq/nin match points without text;
// in [] matches nothing, nin [] everything; gte/lt compare the number the
// text parses to (booleans and words never match); exists is a present
// non-null key, even an empty string. Corpus rows: corpus.ts SOURCE_ROWS.

const BOTH = [PROJECT_A, PROJECT_B];
const res = (key: string): MetricAttrRef => ({ scope: 'resource', key });
const met = (key: string): MetricAttrRef => ({ scope: 'metric', key });
const f = (ref: MetricAttrRef, op: MetricAttrFilter['op'], ...values: string[]): MetricAttrFilter => ({
  ...ref,
  op,
  ...(values.length > 0 ? { values } : {}),
});
const sorted = (xs: string[]): string[] => [...xs].sort();

type LabelQuery = { projectId: string | string[]; metricName: string; scope?: 'metric' | 'resource'; window?: boolean };

function describeMetricAttrConformance(ctx: ConformanceContext): void {
  /**
   * `<bucket> <label>... <value>` lines, sorted, with the labels named by
   * `groupBy` then `groupByAttrs`; every bucket must carry exactly those labels.
   */
  const lines = async (metricName: string, extra: Partial<MetricAggregateParams>, aggregation: MetricAggregationFn = 'sum'): Promise<string[]> => {
    const { timeseries } = await ctx.subject().aggregateMetrics({
      projectId: BOTH,
      metricName,
      from: WINDOW.from,
      to: WINDOW.to,
      interval: '15m',
      aggregation,
      ...extra,
    });
    const labelKeys = [...(extra.groupBy ?? []), ...(extra.groupByAttrs ?? []).map(metricAttrLabel)];
    for (const b of timeseries) {
      expect(Object.keys(b.labels ?? {}).sort(), 'labels of every bucket').toEqual([...labelKeys].sort());
    }
    return timeseries.map((b) => [new Date(b.bucket).toISOString(), ...labelKeys.map((k) => b.labels?.[k]), b.value].join(' ')).sort();
  };
  const cpu = (filters: MetricAttrFilter[]) => lines(METRIC_CPU, { filters });
  const queue = (filters: MetricAttrFilter[]) => lines(METRIC_QUEUE, { filters });

  it('MT07 group by a resource attribute', async () => {
    expect(await lines(METRIC_CPU, { groupByAttrs: [res('host.name')] })).toEqual(sorted([
      `${at(0)}  60`,
      `${at(0)} host-1 30`,
      `${at(0)} host-2 90`,
      `${at(15)} host-1 30`,
    ]));
    // A number groups by its text form.
    expect(await lines(METRIC_CPU, { groupByAttrs: [res('host.cpus')] }, 'avg')).toEqual(sorted([
      `${at(0)}  60`,
      `${at(0)} 4 45`,
      `${at(0)} 8 15`,
      `${at(15)} 8 30`,
    ]));
    expect(await lines(METRIC_CPU, { projectId: PROJECT_B, groupByAttrs: [res('host.name')] })).toEqual([`${at(0)} host-2 50`]);
  });

  it('MT08 group by a metric attribute: number, numeric string, word and boolean as text', async () => {
    expect(await lines(METRIC_CPU, { groupByAttrs: [met('cpu.core')] })).toEqual(sorted([
      `${at(0)} 0 20`,
      `${at(0)} 1 40`,
      `${at(0)} 2 10`,
      `${at(0)} high 50`,
      `${at(0)} true 60`,
      `${at(15)} 4 30`,
    ]));
  });

  it('MT09 legacy groupBy with resource refs, a nested object is not the dotted key', async () => {
    expect(await lines(METRIC_QUEUE, {
      groupBy: ['queue.name'],
      groupByAttrs: [res('service.name'), res('host.name')],
    })).toEqual(sorted([
      `${at(0)} orders checkout host-1 5`,
      `${at(0)} orders checkout host-2 7`,
      `${at(0)} carts cart host-1 2`,
      `${at(0)} orders checkout  9`,
      `${at(0)} carts cart  4`,
      `${at(15)}  cart host-2 4`,
    ]));
  });

  it('MT10 legacy groupBy uses the text form too', async () => {
    expect(await lines(METRIC_CPU, { groupBy: ['cpu.core'] })).toEqual(sorted([
      `${at(0)} 0 20`,
      `${at(0)} 1 40`,
      `${at(0)} 2 10`,
      `${at(0)} high 50`,
      `${at(0)} true 60`,
      `${at(15)} 4 30`,
    ]));
  });

  it('MT11 eq and neq (neq matches a missing key)', async () => {
    expect(await cpu([f(res('host.name'), 'eq', 'host-1')])).toEqual([`${at(0)} 30`, `${at(15)} 30`]);
    expect(await cpu([f(res('host.name'), 'neq', 'host-1')])).toEqual([`${at(0)} 150`]);
    // Numbers and booleans compare by text.
    expect(await cpu([f(met('cpu.core'), 'eq', '4')])).toEqual([`${at(15)} 30`]);
    expect(await cpu([f(met('cpu.core'), 'eq', 'true')])).toEqual([`${at(0)} 60`]);
    expect(await cpu([f(res('host.cpus'), 'eq', '8')])).toEqual([`${at(0)} 30`, `${at(15)} 30`]);
  });

  it('MT12 in and nin (nin matches a missing key)', async () => {
    expect(await cpu([f(met('cpu.state'), 'in', 'user', 'idle')])).toEqual([`${at(0)} 110`, `${at(15)} 30`]);
    expect(await cpu([f(met('cpu.state'), 'nin', 'user')])).toEqual([`${at(0)} 120`]);
    expect(await cpu([f(met('cpu.state'), 'nin', 'user', 'system', 'idle')])).toEqual([`${at(0)} 60`]);
    expect(await cpu([f(met('cpu.core'), 'in', '0', '1', 'high')])).toEqual([`${at(0)} 110`]);
    expect(await cpu([{ ...met('cpu.state'), op: 'in', values: [] }])).toEqual([]);
    expect(await cpu([{ ...met('cpu.state'), op: 'nin', values: [] }])).toEqual([`${at(0)} 180`, `${at(15)} 30`]);
  });

  it('MT13 exists and notExists (an empty string exists)', async () => {
    expect(await cpu([f(met('cpu.state'), 'exists')])).toEqual([`${at(0)} 120`, `${at(15)} 30`]);
    expect(await cpu([f(met('cpu.state'), 'notExists')])).toEqual([`${at(0)} 60`]);
    // MH6 has cpu.state: null, which is a missing key, so it groups under ''.
    expect(await lines(METRIC_CPU, { groupByAttrs: [met('cpu.state')] })).toEqual(sorted([
      `${at(0)}  60`,
      `${at(0)} idle 50`,
      `${at(0)} system 10`,
      `${at(0)} user 60`,
      `${at(15)} user 30`,
    ]));
    expect(await queue([f(res('host.name'), 'exists')])).toEqual([`${at(0)} 15`, `${at(15)} 4`]);
    expect(await queue([f(res('host.name'), 'notExists')])).toEqual([`${at(0)} 12`]);
  });

  it('MT14 gte and lt compare numbers, non-numeric values never match', async () => {
    expect(await cpu([f(met('cpu.core'), 'gte', '1')])).toEqual([`${at(0)} 50`, `${at(15)} 30`]);
    expect(await cpu([f(met('cpu.core'), 'lt', '2')])).toEqual([`${at(0)} 60`]);
    expect(await cpu([f(met('cpu.core'), 'lt', '100')])).toEqual([`${at(0)} 70`, `${at(15)} 30`]);
    expect(await cpu([f(met('cpu.core'), 'gte', '1.5')])).toEqual([`${at(0)} 10`, `${at(15)} 30`]);
    expect(await cpu([f(met('cpu.state'), 'gte', '0')])).toEqual([]);
    expect(await cpu([f(met('cpu.core'), 'gte', 'abc')])).toEqual([]);
    expect(await cpu([f(met('no.such.key'), 'lt', '100')])).toEqual([]);
  });

  it('MT15 resource and metric filters are ANDed, with legacy attributes and group by', async () => {
    expect(await cpu([f(res('host.name'), 'eq', 'host-1'), f(met('cpu.state'), 'eq', 'user')])).toEqual([`${at(0)} 20`, `${at(15)} 30`]);
    expect(await cpu([f(res('host.cpus'), 'gte', '8'), f(met('cpu.core'), 'lt', '4')])).toEqual([`${at(0)} 30`]);
    expect(await lines(METRIC_QUEUE, {
      filters: [f(res('service.name'), 'eq', 'cart'), f(met('queue.name'), 'neq', 'carts')],
      groupByAttrs: [res('host.name')],
    })).toEqual([`${at(15)} host-2 4`]);
    expect(await lines(METRIC_QUEUE, {
      attributes: { 'queue.name': 'orders' },
      filters: [f(res('host.name'), 'in', 'host-1', 'host-2')],
    })).toEqual([`${at(0)} 12`]);
  });

  it('MT16 keys are literal, scopes are separate, objects exist without text', async () => {
    expect(await queue([f(res('host.name'), 'eq', 'nested-host')])).toEqual([]);
    expect(await queue([f(res('host'), 'exists')])).toEqual([`${at(0)} 3`]);
    expect(await queue([f(res('host'), 'neq', 'x'), f(res('host'), 'exists')])).toEqual([`${at(0)} 3`]);
    expect(await cpu([f(met('host.name'), 'exists')])).toEqual([]);
    expect(await cpu([f(res('cpu.state'), 'exists')])).toEqual([]);
  });

  describe('label discovery', () => {
    const labelParams = (q: LabelQuery) => ({
      projectId: q.projectId,
      metricName: q.metricName,
      ...(q.scope ? { scope: q.scope } : {}),
      ...(q.window === false ? {} : WINDOW),
    });
    const keys = async (q: LabelQuery) => sorted((await ctx.subject().getMetricLabelKeys(labelParams(q))).keys ?? []);
    const values = async (q: LabelQuery, key: string) => sorted((await ctx.subject().getMetricLabelValues(labelParams(q), key)).values ?? []);

    it('MT17 label keys per scope, an empty metric name means every metric', async () => {
      expect(await keys({ projectId: PROJECT_A, metricName: '', scope: 'resource' })).toEqual(['host.cpus', 'host.name', 'service.name']);
      expect(await keys({ projectId: PROJECT_B, metricName: '', scope: 'resource' })).toEqual(['host', 'host.cpus', 'host.name', 'service.name']);
      expect(await keys({ projectId: BOTH, metricName: METRIC_QUEUE, scope: 'resource' })).toEqual(['host', 'host.name', 'service.name']);
      expect(await keys({ projectId: PROJECT_A, metricName: METRIC_CPU })).toEqual(['cpu.core', 'cpu.state']);
      expect(await keys({ projectId: PROJECT_A, metricName: METRIC_CPU, scope: 'metric' })).toEqual(['cpu.core', 'cpu.state']);
      expect(await keys({ projectId: BOTH, metricName: '', scope: 'metric' })).toEqual(
        ['cpu.core', 'cpu.state', 'http', 'http.request.method', 'queue.name', 'server.address'],
      );
    });

    it('MT31 label keys are byte ordered before the limit', async () => {
      // No client-side sort: the engine order itself is checked.
      const raw = async (q: LabelQuery, limit: number) =>
        (await ctx.subject().getMetricLabelKeys({ ...labelParams(q), limit })).keys ?? [];
      expect(await raw({ projectId: BOTH, metricName: '', scope: 'metric' }, 3)).toEqual(['cpu.core', 'cpu.state', 'http']);
      expect(await raw({ projectId: PROJECT_B, metricName: '', scope: 'resource' }, 2)).toEqual(['host', 'host.cpus']);
    });

    it('MT18 label values as text, empty values dropped', async () => {
      expect(await values({ projectId: BOTH, metricName: '', scope: 'resource' }, 'host.name')).toEqual(['host-1', 'host-2']);
      expect(await values({ projectId: PROJECT_A, metricName: '', scope: 'resource', window: false }, 'host.name')).toEqual(['host-1', 'host-2', 'host-3']);
      expect(await values({ projectId: BOTH, metricName: METRIC_QUEUE, scope: 'resource' }, 'service.name')).toEqual(['cart', 'checkout']);
      expect(await values({ projectId: BOTH, metricName: '', scope: 'resource' }, 'host.cpus')).toEqual(['4', '8']);
      expect(await values({ projectId: [PROJECT_A, PROJECT_B, PROJECT_C], metricName: '', scope: 'resource' }, 'service.name')).toEqual(
        ['cart', 'checkout', 'hw-agent', 'jobs'],
      );
      expect(await values({ projectId: BOTH, metricName: METRIC_CPU }, 'cpu.core')).toEqual(['0', '1', '2', '4', 'high', 'true']);
      expect(await values({ projectId: BOTH, metricName: '' }, 'queue.name')).toEqual(['carts', 'orders']);
    });
  });

  it('MT19 metric names filtered by attributes', async () => {
    const names = async (projectId: string | string[], filters?: MetricAttrFilter[]) =>
      sorted((await ctx.subject().getMetricNames({ projectId, ...WINDOW, ...(filters ? { filters } : {}) })).names.map((n) => n.name));
    expect(await names(BOTH)).toEqual(sorted([METRIC_QUEUE, METRIC_REQUESTS, METRIC_CPU]));
    expect(await names(BOTH, [f(res('host.name'), 'eq', 'host-1')])).toEqual(sorted([METRIC_QUEUE, METRIC_CPU]));
    expect(await names(PROJECT_B, [f(res('service.name'), 'eq', 'cart')])).toEqual([METRIC_QUEUE]);
    expect(await names(BOTH, [f(res('service.name'), 'eq', 'hw-agent'), f(met('cpu.core'), 'gte', '4')])).toEqual([METRIC_CPU]);
    expect(await names(BOTH, [f(res('host.name'), 'eq', 'host-3')])).toEqual([]);
  });

  describe('sources', () => {
    const sources = async (params: Partial<MetricSourcesParams> & Pick<MetricSourcesParams, 'key'>) =>
      (await ctx.subject().getMetricSources({ projectId: BOTH, ...WINDOW, ...params })).sources.map((s) => ({
        value: s.value,
        projectIds: s.projectIds,
        lastSeen: new Date(s.lastSeen).toISOString(),
        metricCount: s.metricCount,
        pointCount: s.pointCount,
        co: s.co,
      }));

    it('MT20 hosts with their services', async () => {
      expect(await sources({ key: 'host.name', coKeys: ['service.name'] })).toEqual([
        { value: 'host-1', projectIds: BOTH, lastSeen: at(16), metricCount: 2, pointCount: 5, co: { 'service.name': ['cart', 'checkout', 'hw-agent'] } },
        { value: 'host-2', projectIds: BOTH, lastSeen: at(17), metricCount: 2, pointCount: 4, co: { 'service.name': ['cart', 'checkout', 'hw-agent'] } },
      ]);
    });

    it('MT21 metric name prefixes include and exclude', async () => {
      expect(await sources({ key: 'service.name', excludeMetricPrefixes: ['system.'], coKeys: ['host.name'] })).toEqual([
        { value: 'cart', projectIds: BOTH, lastSeen: at(17), metricCount: 1, pointCount: 4, co: { 'host.name': ['host-1', 'host-2'] } },
        { value: 'checkout', projectIds: [PROJECT_A], lastSeen: at(6), metricCount: 1, pointCount: 3, co: { 'host.name': ['host-1', 'host-2'] } },
      ]);
      expect(await sources({ key: 'service.name', includeMetricPrefixes: ['system.'] })).toEqual([
        { value: 'hw-agent', projectIds: BOTH, lastSeen: at(16), metricCount: 1, pointCount: 6, co: {} },
      ]);
      expect(await sources({
        key: 'service.name',
        projectId: [PROJECT_A, PROJECT_B, PROJECT_C],
        includeMetricPrefixes: ['app.'],
        excludeMetricPrefixes: ['app.queue'],
      })).toEqual([
        { value: 'jobs', projectIds: [PROJECT_C], lastSeen: at(10), metricCount: 1, pointCount: 4, co: {} },
      ]);
      // Empty prefix lists filter nothing.
      expect((await sources({ key: 'service.name', includeMetricPrefixes: [], excludeMetricPrefixes: [] })).map((s) => s.value))
        .toEqual(['cart', 'checkout', 'hw-agent']);
    });

    it('MT22 ordered by value with a limit', async () => {
      expect((await sources({ key: 'service.name', includeMetricPrefixes: ['system.', 'app.'] })).map((s) => s.value)).toEqual(['cart', 'checkout', 'hw-agent']);
      expect((await sources({ key: 'service.name', limit: 2 })).map((s) => s.value)).toEqual(['cart', 'checkout']);
    });

    it('MT23 project scope, a missing co-key is an empty list', async () => {
      expect(await sources({ projectId: PROJECT_B, key: 'host.name', coKeys: ['service.name', 'missing.key'] })).toEqual([
        { value: 'host-1', projectIds: [PROJECT_B], lastSeen: at(3), metricCount: 1, pointCount: 1, co: { 'service.name': ['cart'], 'missing.key': [] } },
        { value: 'host-2', projectIds: [PROJECT_B], lastSeen: at(17), metricCount: 2, pointCount: 2, co: { 'service.name': ['cart', 'hw-agent'], 'missing.key': [] } },
      ]);
    });

    it('MT24 the window bounds points and lastSeen', async () => {
      expect(await sources({ projectId: PROJECT_A, from: minutes(-120), to: minutes(10), key: 'host.name' })).toEqual([
        { value: 'host-1', projectIds: [PROJECT_A], lastSeen: at(3), metricCount: 2, pointCount: 3, co: {} },
        { value: 'host-2', projectIds: [PROJECT_A], lastSeen: at(2), metricCount: 2, pointCount: 2, co: {} },
        { value: 'host-3', projectIds: [PROJECT_A], lastSeen: at(-60), metricCount: 1, pointCount: 1, co: {} },
      ]);
    });

    it('MT26 source series fold to the same answers', async () => {
      const series = async (params: Partial<MetricSourceSeriesParams>) =>
        (await ctx.subject().getMetricSourceSeries({ projectId: BOTH, ...WINDOW, keys: ['host.name', 'service.name'], ...params })).series
          .map((s) => [s.projectId, s.metricName, s.values['host.name'], s.values['service.name'], new Date(s.firstSeen).getTime(), new Date(s.lastSeen).getTime()] as const)
          .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
      const rows = await series({});
      expect(new Set(rows.map((r) => r.slice(0, 4).join('|'))).size).toBe(rows.length);
      for (const [key, index] of [['host.name', 2], ['service.name', 3]] as const) {
        const other = index === 2 ? 3 : 2;
        const coKey = index === 2 ? 'service.name' : 'host.name';
        const folded = sorted([...new Set(rows.map((r) => r[index]).filter((v) => v !== ''))]).map((value) => {
          const own = rows.filter((r) => r[index] === value);
          return {
            value,
            projectIds: sorted([...new Set(own.map((r) => r[0]))]),
            lastSeen: new Date(Math.max(...own.map((r) => r[5]))).toISOString(),
            metricCount: new Set(own.map((r) => r[1])).size,
            co: { [coKey]: sorted([...new Set(own.map((r) => r[other]).filter((v) => v !== ''))]) },
          };
        });
        expect(folded).toEqual((await sources({ key, coKeys: [coKey] })).map(({ pointCount: _points, ...rest }) => rest));
      }
      // The window bounds the first and last point, an unknown organization sees nothing.
      const early = await series({ projectId: PROJECT_A, from: minutes(-120), to: minutes(10) });
      expect(early.filter((r) => r[2] === 'host-3').map((r) => [r[4], r[5]])).toEqual([[minutes(-60).getTime(), minutes(-60).getTime()]]);
      expect(await series({ organizationId: '00000000-0000-4000-8000-0000000000ff' })).toEqual([]);
      // Points with none of the attributes are left out.
      expect(await series({ keys: ['missing.key'] })).toEqual([]);
    });

    it('MT34 the overview keeps the points of the hour the range starts in', async () => {
      // Engines that read hourly totals count the whole first hour; none may drop it.
      const { services } = await ctx.subject().getMetricsOverview({ projectId: PROJECT_A, from: minutes(10), to: minutes(30) });
      expect(services.flatMap((s) => s.metrics.map((m) => m.metricName))).toContain(METRIC_REQUESTS);
    });

    it('MT25 co-key values are distinct and sorted', async () => {
      expect(await sources({ projectId: PROJECT_C, key: 'host.name', coKeys: ['service.instance.id', 'service.name'] })).toEqual([
        {
          value: 'host-9', projectIds: [PROJECT_C], lastSeen: at(10), metricCount: 1, pointCount: 4,
          co: { 'service.instance.id': ['i-01', 'i-02', 'i-10'], 'service.name': ['jobs'] },
        },
      ]);
    });
  });
}
