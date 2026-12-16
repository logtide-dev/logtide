// Renders the real option with the real echarts, server side (no DOM canvas): the component tests mock
// echarts, so a malformed option only shows here.
import { describe, it, expect } from 'vitest';
import * as echarts from 'echarts';
import type { EChartsOption } from 'echarts';
import type { SpanAlertPreview } from '$lib/api/alerts';
import { spanPreviewOption } from './span-preview-option';

function render(option: EChartsOption): string {
  const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 640, height: 224 });
  try {
    chart.setOption(option);
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
}

const t0 = Date.parse('2026-12-15T10:00:00.000Z');
const point = (i: number, value: number | null, stored = 20) => ({
  time: new Date(t0 + i * 300_000).toISOString(),
  value,
  stored,
});

function preview(over: Partial<SpanAlertPreview> = {}): SpanAlertPreview {
  return {
    from: new Date(t0).toISOString(),
    to: new Date(t0 + 12 * 300_000).toISOString(),
    bucketSeconds: 300,
    threshold: 500,
    estimated: false,
    groupsCapped: false,
    wouldFire: 1,
    groups: [
      { values: ['api'], points: Array.from({ length: 12 }, (_, i) => point(i, i === 5 ? 800 : 200)) },
      { values: ['web'], points: Array.from({ length: 12 }, (_, i) => point(i, i % 4 === 0 ? null : 120)) },
    ],
    ...over,
  };
}

const COLORS = ['rgb(1, 2, 3)', 'rgb(4, 5, 6)'];

/** Line paths drawn in one series colour (the stroke of a line, not of a dot or a grid line). */
function linesOf(svg: string, color: string): number {
  const paths = svg.match(/<path[^>]*>/g) ?? [];
  return paths.filter((p) => p.includes(`stroke="${color}"`) && /fill="none"/.test(p)).length;
}

describe('span preview option with the real echarts (PO01)', () => {
  it('draws one line per group and one threshold line', () => {
    const svg = render(spanPreviewOption(preview(), COLORS, 'ms'));
    expect(svg).toContain('<svg');
    expect(linesOf(svg, COLORS[0])).toBeGreaterThanOrEqual(1);
    expect(linesOf(svg, COLORS[1])).toBeGreaterThanOrEqual(1);
    // the threshold line is dashed and carries its label
    const dashed = (svg.match(/<path[^>]*stroke-dasharray[^>]*>/g) ?? []).length;
    expect(dashed).toBe(1);
    expect(svg).toContain('500 ms');
  });

  it('keeps the threshold line on the chart when it is far above the data', () => {
    const far = preview({ threshold: 90_000 });
    const option = spanPreviewOption(far, COLORS, 'ms') as { yAxis: { max: number } };
    expect(option.yAxis.max).toBeGreaterThanOrEqual(90_000);
    const svg = render(option as EChartsOption);
    expect((svg.match(/<path[^>]*stroke-dasharray[^>]*>/g) ?? []).length).toBe(1);
  });

  it('keeps the threshold line on the chart when the data is far above it', () => {
    const option = spanPreviewOption(preview({ threshold: 5 }), COLORS, 'ms') as { yAxis: { min: number; max: number } };
    expect(option.yAxis.min).toBe(0);
    expect(option.yAxis.max).toBeGreaterThanOrEqual(800);
  });

  it('draws breaching buckets of an above rule with the error tone', () => {
    const option = spanPreviewOption(preview(), COLORS, 'ms', 'above') as any;
    const first = option.series[0];
    const size = first.symbolSize as (v: unknown, p: { dataIndex: number }) => number;
    expect(size(800, { dataIndex: 5 })).toBeGreaterThan(0);
    expect(size(200, { dataIndex: 0 })).toBe(0);
    const color = first.itemStyle.color as (p: { dataIndex: number }) => string;
    expect(color({ dataIndex: 5 })).toMatch(/^#/);
    expect(color({ dataIndex: 0 })).toBe(COLORS[0]);
    const below = spanPreviewOption(preview(), COLORS, 'ms', 'below') as any;
    const sizeBelow = below.series[0].symbolSize as (v: unknown, p: { dataIndex: number }) => number;
    expect(sizeBelow(200, { dataIndex: 0 })).toBeGreaterThan(0);
    expect(sizeBelow(800, { dataIndex: 5 })).toBe(0);
  });

  it('renders points that are all null', () => {
    const p = preview({
      groups: [{ values: ['api'], points: Array.from({ length: 4 }, (_, i) => point(i, null, 2)) }],
    });
    expect(render(spanPreviewOption(p, COLORS, 'ms'))).toContain('<svg');
  });

  it('renders a single point', () => {
    const p = preview({ groups: [{ values: ['api'], points: [point(0, 300)] }] });
    expect(render(spanPreviewOption(p, COLORS, 'ms'))).toContain('<svg');
  });

  it('renders zero groups', () => {
    expect(render(spanPreviewOption(preview({ groups: [], wouldFire: 0 }), COLORS, 'ms'))).toContain('<svg');
  });

  it('renders a percent and a count preview', () => {
    expect(render(spanPreviewOption(preview({ threshold: 5 }), COLORS, '%'))).toContain('5%');
    expect(render(spanPreviewOption(preview({ threshold: 100 }), COLORS, 'spans', 'below'))).toContain('<svg');
  });

  it('has no toolbox and escapes untrusted group values in the tooltip', () => {
    const p = preview({ groups: [{ values: ['<img src=x onerror=alert(1)>', null], points: [point(0, 300)] }] });
    const option = spanPreviewOption(p, COLORS, 'ms') as any;
    expect(option.toolbox?.show).toBe(false);
    const html = option.tooltip.formatter([{ dataIndex: 0, value: 300, color: 'rgb(1, 2, 3)', seriesName: option.series[0].name }]);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(html).toContain('(not set)');
  });

  it('formats a small non-zero value as non-zero and uses en-US numbers', () => {
    const option = spanPreviewOption(preview({ groups: [{ values: ['a'], points: [point(0, 0.02)] }] }), COLORS, '%') as any;
    const html = option.tooltip.formatter([{ dataIndex: 0, value: 0.02, color: 'x', seriesName: 'a' }]);
    expect(html).toContain('&lt;0.1%');
    const big = spanPreviewOption(preview({ groups: [{ values: ['a'], points: [point(0, 12345)] }] }), COLORS, 'spans') as any;
    expect(big.tooltip.formatter([{ dataIndex: 0, value: 12345, color: 'x', seriesName: 'a' }])).toContain('12,345');
  });
});
