import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import * as echarts from 'echarts';
import type { EChartsOption } from 'echarts';
import AnalyzeTable from './AnalyzeTable.svelte';
import OperationsTab from './OperationsTab.svelte';
import EstimatedHint from './EstimatedHint.svelte';
import TraceTable from './TraceTable.svelte';
import { formatMeasure } from './analyze-model';
import { seriesColors, seriesOption } from './series-option';
import { heatmapOption } from './heatmap-model';
import { fewSamplesTitle, estimatedText } from './estimated';
import type { OperationRow, SpanAggregateGroup, SpanHeatmapResponse, TraceRecord } from '$lib/api/traces';

function g(values: Array<string | null>, count: number, extra: Partial<SpanAggregateGroup> = {}): SpanAggregateGroup {
  return {
    values,
    count,
    errorCount: 10,
    errorRate: 0.0714,
    avgMs: 12.4,
    p50Ms: 8,
    p95Ms: 1500,
    p99Ms: 2400,
    sumMs: count * 12,
    ...extra,
  };
}

function tableProps(groups: SpanAggregateGroup[], over: Record<string, unknown> = {}) {
  return {
    groups,
    totalGroups: groups.length,
    percentiles: 'exact',
    measure: 'count',
    dims: [{ field: 'service' }],
    loading: false,
    error: null,
    serviceOrder: [],
    onRetry: vi.fn(),
    onFilter: vi.fn(),
    onExclude: vi.fn(),
    onViewSpans: vi.fn(),
    ...over,
  } as never;
}

describe('formatMeasure estimated', () => {
  it('prefixes a count and an error rate, never zero, never a plain number', () => {
    expect(formatMeasure(1234.4, 'count', { estimated: true })).toBe('~1,234');
    expect(formatMeasure(1234.4, 'count')).toBe('1,234');
    expect(formatMeasure(0.3, 'count', { estimated: true })).toBe('~1');
    expect(formatMeasure(0, 'count', { estimated: true })).toBe('0');
    expect(formatMeasure(0.0714, 'errorRate', { estimated: true })).toBe('~7.1%');
    expect(formatMeasure(0, 'errorRate', { estimated: true })).toBe('0%');
    expect(formatMeasure(0.00001, 'errorRate', { estimated: true })).toBe('<0.1%');
  });

  it('leaves durations alone: percentiles come from stored spans', () => {
    expect(formatMeasure(1500, 'p95', { estimated: true })).toBe('1.5s');
    expect(formatMeasure(12.4, 'avg', { estimated: true })).toBe('12ms');
  });

  it('a non-zero count without the mark never reads as zero either', () => {
    expect(formatMeasure(0.4, 'count')).toBe('1');
  });
});

describe('estimated helpers', () => {
  it('words the hint with the stored number, en-US', () => {
    expect(estimatedText(124)).toBe('Estimated from a sampled project. 124 spans are stored.');
    expect(estimatedText(1)).toBe('Estimated from a sampled project. 1 span is stored.');
    expect(estimatedText(12345)).toContain('12,345 spans are stored');
    expect(estimatedText(null)).toBe('Estimated from a sampled project.');
  });

  it('few samples uses the stored number', () => {
    expect(fewSamplesTitle(4)).toBe('Based on 4 spans');
    expect(fewSamplesTitle(1)).toBe('Based on 1 span');
    expect(fewSamplesTitle(10)).toBeUndefined();
    expect(fewSamplesTitle(undefined)).toBeUndefined();
  });
});

describe('EstimatedHint', () => {
  it('opens an explanation with the keyboard and keeps it out of the way until then', async () => {
    render(EstimatedHint, { stored: 124 });
    expect(screen.getByTestId('estimated-hint')).toHaveTextContent('Estimated from a sampled project. 124 spans are stored.');
    const button = screen.getByRole('button', { name: /what does estimated mean/i });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('estimated-explanation')).toBeNull();
    button.focus();
    await fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('estimated-explanation')).toHaveTextContent(/percentiles come from stored spans/i);
  });
});

describe('AnalyzeTable estimated', () => {
  it('EM01 marks an estimated group and says how many spans are stored', () => {
    render(
      AnalyzeTable,
      tableProps([
        g(['checkout'], 1234.4, { stored: 124, estimated: true }),
        g(['cart'], 1234, { stored: 1234, estimated: false }),
      ]),
    );
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('~1,234');
    expect(rows[1]).toHaveTextContent('1,234');
    expect(rows[1].textContent).not.toContain('~');
    expect(screen.getByTestId('estimated-hint')).toHaveTextContent('1,358 spans are stored');
  });

  it('EM01 the hint carries the stored sum of a single estimated group', () => {
    render(AnalyzeTable, tableProps([g(['checkout'], 1234.4, { stored: 124, estimated: true })]));
    expect(screen.getByTestId('estimated-hint')).toHaveTextContent('124 spans are stored');
  });

  it('shows no hint and no mark without an estimate, and keeps working on a response without the new fields', () => {
    render(AnalyzeTable, tableProps([g(['checkout'], 1234)]));
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
    expect(document.body.textContent).not.toContain('~');
  });

  it('EM02 a percentile cell of a group with fewer than 10 stored spans says so', () => {
    render(AnalyzeTable, tableProps([g(['checkout'], 100, { stored: 4, estimated: true }), g(['cart'], 100, { stored: 50 })]));
    const rows = screen.getAllByRole('row').slice(1);
    const few = rows[0].querySelector('[title="Based on 4 spans"]');
    expect(few).not.toBeNull();
    expect(few!.className).toContain('text-muted-foreground');
    expect(rows[1].querySelector('[title^="Based on"]')).toBeNull();
  });

  it('the few samples hint reads the stored number, not the estimate', () => {
    render(AnalyzeTable, tableProps([g(['checkout'], 100000, { stored: 9, estimated: true })]));
    expect(document.querySelector('[title="Based on 9 spans"]')).not.toBeNull();
  });

  it('EM05 the mark sits inside the existing cell: same columns, same width classes', () => {
    const plain = render(AnalyzeTable, tableProps([g(['a'], 1234, { stored: 1234 })]));
    const plainHeads = screen.getAllByRole('columnheader').length;
    const plainCell = document.querySelector('[data-measure-cell]')!.parentElement!.className;
    plain.unmount();
    render(AnalyzeTable, tableProps([g(['a'], 1234.4, { stored: 124, estimated: true })]));
    expect(screen.getAllByRole('columnheader')).toHaveLength(plainHeads);
    expect(document.querySelector('[data-measure-cell]')!.parentElement!.className).toBe(plainCell);
  });
});

function op(over: Partial<OperationRow> = {}): OperationRow {
  return {
    service: 'api',
    operation: 'GET /a',
    count: 1234.4,
    errorCount: 88,
    errorRate: 0.071,
    avgMs: 10,
    p50Ms: 8,
    p95Ms: 900,
    p99Ms: 90,
    throughputPerMin: 12.4,
    ...over,
  };
}

describe('OperationsTab estimated', () => {
  const opProps = (rows: OperationRow[]) =>
    ({ rows, loading: false, error: null, serviceOrder: ['api'], onOpen: () => {}, onRetry: () => {} }) as never;

  it('EM03 marks requests, error rate and throughput of an estimated row, not p95', () => {
    render(OperationsTab, opProps([op({ estimated: true })]));
    const row = screen.getAllByRole('row')[1];
    expect(row).toHaveTextContent('~1,234');
    expect(row).toHaveTextContent('~7.1%');
    expect(row).toHaveTextContent('~12/min');
    expect(row).toHaveTextContent('900ms');
    expect(row.textContent).not.toMatch(/~900/);
    expect(screen.getByTestId('estimated-hint')).toBeInTheDocument();
  });

  it('marks only the rows that are estimated', () => {
    render(OperationsTab, opProps([op({ estimated: true }), op({ operation: 'GET /b', count: 50 })]));
    const rows = screen.getAllByRole('row').slice(1);
    const withMark = rows.filter((r) => r.textContent?.includes('~'));
    expect(withMark).toHaveLength(1);
  });

  it('shows nothing for rows without the flag', () => {
    render(OperationsTab, opProps([op()]));
    expect(document.body.textContent).not.toContain('~');
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
  });
});

function renderSvg(option: EChartsOption): string {
  const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 800, height: 288 });
  try {
    chart.setOption(option);
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
}

const t0 = Date.parse('2026-12-15T10:00:00.000Z');
const from = new Date(t0);
const to = new Date(t0 + 3 * 3600_000 - 1);

function seriesGroup(name: string, estimated?: boolean): SpanAggregateGroup {
  return g([name], 30, {
    estimated,
    series: [0, 1, 2].map((i) => ({
      time: new Date(t0 + i * 3600_000).toISOString(),
      count: 10.4,
      errorCount: 1,
      errorRate: 0.1,
      p50Ms: 1,
      p95Ms: 2,
      p99Ms: 3,
    })),
  });
}

describe('EM04 chart tooltips with the real echarts', () => {
  const point = (option: EChartsOption, indexes: number[]) => {
    const formatter = (option.tooltip as { formatter: (p: unknown) => string }).formatter;
    return formatter(
      indexes.map((i) => ({ dataIndex: 1, value: 10.4, color: 'red', seriesName: `s${i}`, seriesIndex: i })),
    );
  };

  it('prints "estimated" once for an estimated series, with the mark on the value', () => {
    const groups = [seriesGroup('api', true), seriesGroup('web', true)];
    const option = seriesOption({
      groups,
      measure: 'count',
      bucketSeconds: 3600,
      colors: seriesColors(groups, true, []),
      isolated: null,
      from,
      to,
    });
    expect(renderSvg(option)).toContain('<svg');
    const html = point(option, [0, 1]);
    expect(html.match(/estimated/g)).toHaveLength(1);
    expect(html).toContain('~10');
  });

  it('prints nothing about estimates for a series that is not', () => {
    const groups = [seriesGroup('api', false)];
    const option = seriesOption({ groups, measure: 'count', bucketSeconds: 3600, colors: ['red'], isolated: null, from, to });
    expect(point(option, [0])).not.toContain('estimated');
    expect(point(option, [0])).not.toContain('~');
  });

  it('does not call a latency series estimated', () => {
    const groups = [seriesGroup('api', true)];
    const option = seriesOption({ groups, measure: 'p95', bucketSeconds: 3600, colors: ['red'], isolated: null, from, to });
    expect(point(option, [0])).not.toContain('estimated');
  });

  it('heatmap tooltip says estimated and rounds the cells', () => {
    const data: SpanHeatmapResponse = {
      bounds: [1, 2, 5, 10, 20, 50, 100, 200],
      bucketSeconds: 3600,
      estimated: true,
      cells: [{ time: new Date(t0).toISOString(), bucket: 3, count: 1234.4, errorCount: 0.4 }],
    };
    const option = heatmapOption({ data, from, to, showErrors: false });
    expect(renderSvg(option)).toContain('<svg');
    const formatter = (option.tooltip as { formatter: (p: unknown) => string }).formatter;
    const html = formatter({ value: [0, 3, 1234.4] });
    expect(html).toContain('~1,234');
    expect(html).toContain('~1');
    expect(html).toContain('estimated');
  });

  it('heatmap tooltip stays plain without the flag', () => {
    const data: SpanHeatmapResponse = {
      bounds: [1, 2, 5, 10, 20, 50, 100, 200],
      bucketSeconds: 3600,
      cells: [{ time: new Date(t0).toISOString(), bucket: 3, count: 12, errorCount: 0 }],
    };
    const option = heatmapOption({ data, from, to, showErrors: false });
    const formatter = (option.tooltip as { formatter: (p: unknown) => string }).formatter;
    expect(formatter({ value: [0, 3, 12] })).not.toMatch(/estimated|~/);
  });
});

describe('EM06 the trace list stays on stored numbers', () => {
  it('renders the same rows for a trace that carries an estimated flag', () => {
    const base: TraceRecord = {
      trace_id: 't1',
      service_name: 'api',
      root_service_name: 'api',
      root_operation_name: 'GET /t1',
      start_time: '2026-10-22T10:00:00.000Z',
      end_time: '2026-10-22T10:00:01.000Z',
      duration_ms: 1000,
      span_count: 1500,
      error: false,
    };
    const props = (traces: TraceRecord[]) =>
      ({
        traces, projectId: 'p1', serviceOrder: ['api'], loading: false, total: 1, page: 1, pageSize: 50,
        sortBy: 'start_time', sortOrder: 'desc', focusedId: null, peekId: null, filtersActive: false,
        onSort: vi.fn(), onPageChange: vi.fn(), onPageSizeChange: vi.fn(), onFocus: vi.fn(), onPeek: vi.fn(),
        onOpen: vi.fn(), onCopyId: vi.fn(), onClearFilters: vi.fn(),
      }) as never;
    const a = render(TraceTable, props([base]));
    const rowsOf = (el: HTMLElement) => [...el.querySelectorAll('[data-trace-row]')].map((r) => r.outerHTML);
    const before = rowsOf(a.container);
    a.unmount();
    const b = render(TraceTable, props([{ ...base, estimated: true } as TraceRecord]));
    expect(before.length).toBeGreaterThan(0);
    expect(rowsOf(b.container)).toEqual(before);
    expect(document.body.textContent).not.toMatch(/~|estimated/i);
  });
});
