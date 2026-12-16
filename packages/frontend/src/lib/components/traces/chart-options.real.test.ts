// Renders the real option objects with the real echarts, server side (no DOM canvas): the component
// tests mock echarts, so a malformed option (a heatmap without a visualMap, say) only shows here.
import { describe, it, expect } from 'vitest';
import * as echarts from 'echarts';
import type { EChartsOption } from 'echarts';
import type { SpanAggregateGroup, SpanHeatmapResponse } from '$lib/api/traces';
import { heatmapOption } from './heatmap-model';
import { seriesColors, seriesOption } from './series-option';

function render(option: EChartsOption): string {
  const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 800, height: 288 });
  try {
    chart.setOption(option);
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
}

const BOUNDS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000];
const t0 = Date.parse('2026-12-15T10:00:00.000Z');
const from = new Date(t0);
const to = new Date(t0 + 6 * 3600_000 - 1);
const heat = (cells: SpanHeatmapResponse['cells']): SpanHeatmapResponse => ({ bounds: BOUNDS, bucketSeconds: 3600, cells });
const cell = (hours: number, bucket: number, count: number, errorCount = 0) => ({
  time: new Date(t0 + hours * 3600_000).toISOString(),
  bucket,
  count,
  errorCount,
});

describe('heatmap option with the real echarts', () => {
  it('renders normal data and keeps a colour per cell', () => {
    const svg = render(heatmapOption({ data: heat([cell(0, 3, 100), cell(1, 4, 1), cell(2, 5, 12, 5)]), from, to, showErrors: false }));
    expect(svg).toContain('<svg');
    // Each cell keeps its own opacity (a visualMap must exist, but it must not recolour the cells).
    const cells = svg.match(/<path[^>]*ecmeta_series_index="0"[^>]*>/g) ?? [];
    expect(cells).toHaveLength(3);
    const opacities = new Set(cells.map((c) => /fill-opacity="([^"]+)"/.exec(c)?.[1] ?? '1'));
    expect(opacities.size).toBe(3);
  });

  it('renders the errors view', () => {
    const svg = render(heatmapOption({ data: heat([cell(0, 3, 100, 10), cell(1, 4, 2, 1)]), from, to, showErrors: true }));
    expect(svg).toContain('<svg');
  });

  it('renders empty data', () => {
    expect(render(heatmapOption({ data: heat([]), from, to, showErrors: false }))).toContain('<svg');
  });

  it('renders a single cell', () => {
    expect(render(heatmapOption({ data: heat([cell(2, 6, 1)]), from, to, showErrors: false }))).toContain('<svg');
  });
});

function group(name: string, counts: Array<number | null>, step = 3600_000): SpanAggregateGroup {
  return {
    values: [name],
    count: 10,
    errorCount: 0,
    errorRate: 0,
    avgMs: 1,
    p50Ms: 1,
    p95Ms: 1,
    p99Ms: 1,
    sumMs: 1,
    series: counts.flatMap((c, i) =>
      c === null
        ? []
        : [{ time: new Date(t0 + i * step).toISOString(), count: c, errorCount: 0, errorRate: 0, p50Ms: 1, p95Ms: 1, p99Ms: 1 }],
    ),
  };
}

describe('series option with the real echarts', () => {
  const groups = [group('api', [1, 2, 3]), group('web', [3, null, 1])];
  const colors = seriesColors(groups, true, ['api', 'web']);

  it('renders lines for a count', () => {
    const svg = render(seriesOption({ groups, measure: 'count', bucketSeconds: 3600, colors, isolated: null, from, to }));
    expect(svg).toContain('<svg');
    expect(svg).toContain('<path');
  });

  it('renders a latency measure with gaps and an isolated series', () => {
    const svg = render(seriesOption({ groups, measure: 'p95', bucketSeconds: 3600, colors, isolated: '["api"]', from, to }));
    expect(svg).toContain('<svg');
  });

  it('renders without a range and with no points at all', () => {
    expect(render(seriesOption({ groups, measure: 'count', bucketSeconds: 3600, colors, isolated: null }))).toContain('<svg');
    expect(
      render(seriesOption({ groups: [group('api', [])], measure: 'count', bucketSeconds: 3600, colors: ['red'], isolated: null, from, to })),
    ).toContain('<svg');
  });
});
