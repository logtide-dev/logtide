import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/svelte';
import AlertHistoryTable from './AlertHistoryTable.svelte';
import type { AlertHistory, AlertRule } from '$lib/api/alerts';
import { parseLogQuery, type DetectionEvent } from '@logtide/shared';

function hist(over: Partial<AlertHistory> = {}): AlertHistory {
  return {
    id: 'h1',
    ruleId: 'r1',
    ruleName: 'High errors',
    projectId: 'p1',
    projectName: 'Web',
    triggeredAt: '2026-10-20T10:00:00.000Z',
    logCount: 14,
    notified: true,
    error: null,
    threshold: 10,
    timeWindow: 5,
    service: null,
    level: ['error'],
    alertType: 'threshold',
    baselineMetadata: null,
    ...over,
  };
}

function rule(over: Partial<AlertRule> = {}): AlertRule {
  return {
    id: 'r1',
    organizationId: 'org-1',
    projectId: 'p1',
    name: 'High errors',
    enabled: true,
    service: 'api',
    level: ['error', 'critical'],
    threshold: 10,
    timeWindow: 5,
    alertType: 'threshold',
    baselineType: null,
    deviationMultiplier: null,
    minBaselineValue: null,
    cooldownMinutes: null,
    sustainedMinutes: null,
    emailRecipients: [],
    webhookUrl: null,
    metadataFilters: [{ key: 'env', op: 'equals', value: 'prod', include_missing: false } as never],
    query: 'timeout',
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

function det(over: Partial<DetectionEvent> = {}): DetectionEvent {
  return {
    id: 'd1',
    time: '2026-10-20T11:00:00.000Z',
    organizationId: 'org-1',
    projectId: 'p1',
    sigmaRuleId: 'sr1',
    logId: 'log-1',
    severity: 'high',
    ruleTitle: 'Slow queries',
    ruleDescription: null,
    mitreTactics: null,
    mitreTechniques: null,
    service: 'db',
    logLevel: 'warn',
    logMessage: 'slow',
    traceId: 'abcdef1234567890',
    matchedFields: null,
    incidentId: null,
    category: 'database',
    ...over,
  } as DetectionEvent;
}

function mount(props: Record<string, unknown> = {}) {
  const onLoadMore = vi.fn();
  render(AlertHistoryTable, {
    props: {
      alerts: [],
      detections: [],
      rules: [],
      projectNames: { p1: 'Web' },
      loading: false,
      hasMore: false,
      onLoadMore,
      ...props,
    },
  });
  return { onLoadMore };
}

const hrefs = () => screen.queryAllByRole('link').map((a) => a.getAttribute('href') ?? '');

afterEach(() => cleanup());

describe('AlertHistoryTable', () => {
  it('Pending uses the neutral tone and not the failed tone', () => {
    mount({ alerts: [hist({ notified: false, error: null })] });
    const pending = screen.getByTestId('result-pending');
    expect(pending.textContent).toContain('Pending');
    expect(pending.className).toContain('bg-secondary');
    expect(pending.className).not.toContain('destructive');
  });

  it('Failed shows the error text', async () => {
    mount({ alerts: [hist({ notified: false, error: 'SMTP refused' })] });
    expect(screen.getByTestId('result-failed').className).toContain('destructive');
    await fireEvent.click(screen.getByRole('button', { name: 'Show error' }));
    expect(screen.getByText('SMTP refused')).toBeTruthy();
  });

  it('Show matched logs link carries project, q with level, service and metadata clauses, and from/to window', () => {
    mount({ alerts: [hist()], rules: [rule()] });
    const href = hrefs().find((h) => h.startsWith('/dashboard/logs'))!;
    const url = new URL(href, 'http://x');
    expect(url.searchParams.get('project')).toBe('p1');
    const q = url.searchParams.get('q')!;
    expect(q).toContain('timeout');
    expect(q).toContain('level:(error OR critical)');
    expect(q).toContain('service:api');
    expect(q).toContain('env:prod');
    const from = new Date(url.searchParams.get('from')!).getTime();
    const to = new Date(url.searchParams.get('to')!).getTime();
    expect(to).toBe(new Date('2026-10-20T10:00:00.000Z').getTime());
    expect(to - from).toBe(5 * 60_000);
  });

  it('deleted rule falls back to history fields and hides View rule', () => {
    mount({ alerts: [hist({ ruleId: 'gone', service: 'worker', level: ['warn'] })], rules: [] });
    const all = hrefs();
    expect(all.some((h) => h.startsWith('/dashboard/alerts?edit='))).toBe(false);
    const url = new URL(all.find((h) => h.startsWith('/dashboard/logs'))!, 'http://x');
    const q = url.searchParams.get('q')!;
    expect(q).toContain('level:warn');
    expect(q).toContain('service:worker');
  });

  it('existing rule shows View rule to edit', () => {
    mount({ alerts: [hist()], rules: [rule()] });
    expect(hrefs()).toContain('/dashboard/alerts?edit=r1');
  });

  it('org-wide alert links to all projects explicitly', () => {
    mount({ alerts: [hist({ projectId: null, projectName: null, ruleId: 'x' })] });
    const href = hrefs().find((h) => h.startsWith('/dashboard/logs'))!;
    expect(new URL(href, 'http://x').searchParams.get('project')).toBe('all');
    expect(screen.getByText('All projects')).toBeTruthy();
  });

  it('detection row links to log, rule and trace', () => {
    mount({ detections: [det()] });
    const all = hrefs();
    expect(all).toContain('/dashboard/logs?logId=log-1&project=p1');
    expect(all).toContain('/dashboard/security/rules/sr1');
    expect(all).toContain('/dashboard/traces/abcdef1234567890?project=p1');
    expect(screen.getByText('Database')).toBeTruthy();
  });

  it('rows merge alerts and detections newest first', () => {
    mount({
      alerts: [hist({ id: 'h-old', ruleName: 'Old alert', triggeredAt: '2026-10-19T10:00:00.000Z' })],
      detections: [det({ time: '2026-10-20T11:00:00.000Z' })],
    });
    const rows = screen.getAllByRole('row').slice(1);
    expect(within(rows[0]).getByText('Slow queries')).toBeTruthy();
    expect(within(rows[1]).getByText('Old alert')).toBeTruthy();
  });

  it('timestamps show a zone label', () => {
    mount({ alerts: [hist()] });
    const time = document.querySelector('time')!;
    expect(time.textContent).toMatch(/[A-Z]{2,5}|GMT|UTC|[+-]\d/);
    expect(time.textContent!.length).toBeGreaterThan(19);
  });

  it('anomaly alerts are labelled Anomaly', () => {
    mount({ alerts: [hist({ alertType: 'rate_of_change' })] });
    expect(screen.getByText('Anomaly')).toBeTruthy();
  });

  it('Load more calls onLoadMore', async () => {
    const { onLoadMore } = mount({ alerts: [hist()], hasMore: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('service value with special characters is encoded in the link', () => {
    mount({ alerts: [hist({ ruleId: 'x', service: 'api & core (v2)' })] });
    const href = hrefs().find((h) => h.startsWith('/dashboard/logs'))!;
    const params = new URL(href, 'http://x').searchParams;
    expect(href).not.toContain('& core');
    const q = params.get('q')!;
    expect(q).toContain('service:"api & core (v2)"');
    expect(parseLogQuery(q).ok).toBe(true);
  });

  it('metric rows show the group, the value against the threshold and an explorer link', () => {
    const metricConfig = {
      query: {
        projectIds: null,
        queries: [{ id: 'A', metricName: 'system.cpu.utilization', aggregation: 'avg' as const, filters: [], groupBy: [] }],
        formulas: [],
        interval: 'auto' as const,
        compareTo: 'none' as const,
        display: 'lines' as const,
      },
      condition: 'above' as const,
      threshold: 0.9,
      window: '5m' as const,
      forEvaluations: 1,
      severity: 'high' as const,
    };
    mount({
      alerts: [
        hist({
          alertType: 'metric',
          ruleName: 'CPU high',
          logCount: 0,
          metricMetadata: {
            query_id: 'A',
            source: 'system.cpu.utilization',
            condition: 'above',
            threshold: 0.9,
            value: 0.953,
            unit: '1',
            window: '5m',
            for_evaluations: 1,
            labels: { 'host.name': 'web-1' },
            group_key: 'host.name=web-1',
          },
        }),
      ],
      rules: [rule({ alertType: 'metric', metricConfig })],
    });
    expect(screen.getByText('Metric')).toBeInTheDocument();
    expect(screen.getByText('CPU high (host.name=web-1)')).toBeInTheDocument();
    expect(screen.getByTestId('metric-value')).toHaveTextContent('95.3% (above 90%)');
    const links = hrefs();
    const explore = links.find((h) => h.startsWith('/dashboard/metrics/explore?'));
    expect(explore).toBeDefined();
    const params = new URL(explore!, 'http://x').searchParams;
    // The rule reads every project: an explicit "all" beats the remembered scope.
    expect(params.get('project')).toBe('all');
    expect(params.get('q')).toBeTruthy();
    expect(params.get('from')).toBeTruthy();
    expect(params.get('to')).toBeTruthy();
    expect(links.some((h) => h.startsWith('/dashboard/logs'))).toBe(false);
    expect(links).toContain('/dashboard/alerts?edit=r1');
  });

  it('span rows are labelled Span, show the value in its unit and link to Analyze', () => {
    mount({
      alerts: [
        hist({
          alertType: 'span',
          ruleName: 'Slow api',
          logCount: 0,
          metricMetadata: {
            query_id: 'p95Ms',
            source: 'p95 duration',
            condition: 'above',
            threshold: 500,
            value: 1234,
            unit: 'ms',
            window: '5m',
            for_evaluations: 2,
            labels: { service: 'api' },
            group_key: '["api"]',
            span: {
              measure: 'p95Ms',
              stored: 40,
              estimated: false,
              groups_capped: false,
              window_from: '2026-12-16T09:55:00.000Z',
              window_to: '2026-12-16T10:00:00.000Z',
              analyze_query: 'tab=analyze&project=p1&service=api',
            },
          },
        }),
      ],
      rules: [rule({ alertType: 'span' })],
    });
    expect(screen.getByText('Span')).toBeInTheDocument();
    expect(screen.getByText('Slow api (service=api)')).toBeInTheDocument();
    expect(screen.getByTestId('metric-value')).toHaveTextContent('1,234 ms (above 500 ms)');
    const links = hrefs();
    expect(links).toContain('/dashboard/traces?tab=analyze&project=p1&service=api');
    expect(links).toContain('/dashboard/alerts?edit=r1');
    expect(links.some((h) => h.startsWith('/dashboard/logs'))).toBe(false);
  });

  it('the explorer link of a metric row carries the rule projects as the scope', () => {
    const metricConfig = {
      query: {
        projectIds: ['p1', 'p2'],
        queries: [{ id: 'A', metricName: 'system.cpu.utilization', aggregation: 'avg' as const, filters: [], groupBy: [] }],
        formulas: [],
        interval: 'auto' as const,
        compareTo: 'none' as const,
        display: 'lines' as const,
      },
      condition: 'above' as const,
      threshold: 0.9,
      window: '5m' as const,
      forEvaluations: 1,
      severity: 'high' as const,
    };
    mount({
      alerts: [hist({ alertType: 'metric', ruleName: 'CPU high', logCount: 0 })],
      rules: [rule({ alertType: 'metric', metricConfig })],
    });
    const explore = hrefs().find((h) => h.startsWith('/dashboard/metrics/explore?'))!;
    expect(new URL(explore, 'http://x').searchParams.get('project')).toBe('p1,p2');
  });
});

describe('AlertHistoryTable span rows, estimates and caps (FW05)', () => {
  function spanRow(measure: string, value: number, span: Record<string, unknown> = {}, threshold = 100) {
    return hist({
      id: `h-${measure}-${value}`,
      alertType: 'span',
      ruleName: 'Traffic',
      logCount: 0,
      metricMetadata: {
        query_id: measure,
        source: measure,
        condition: 'above',
        threshold,
        value,
        unit: 'spans',
        window: '5m',
        for_evaluations: 1,
        labels: {},
        group_key: '[]',
        span: {
          measure,
          stored: 7,
          estimated: false,
          groups_capped: false,
          window_from: '2026-12-16T09:55:00.000Z',
          window_to: '2026-12-16T10:00:00.000Z',
          analyze_query: 'tab=analyze',
          ...span,
        },
      },
    } as never);
  }

  it('marks and rounds an estimated count and says why', () => {
    mount({ alerts: [spanRow('count', 233.33333333333334, { estimated: true })], rules: [rule({ alertType: 'span' })] });
    const value = screen.getByTestId('metric-value');
    expect(value).toHaveTextContent('~233 spans (above 100 spans)');
    expect(value.textContent).not.toContain('233.3');
    expect(screen.getByTestId('estimated-hint')).toHaveTextContent('7 spans are stored');
  });

  it('does not mark percentiles or exact values', () => {
    mount({
      alerts: [spanRow('p95Ms', 1234, { estimated: true }), spanRow('count', 120, { estimated: false })],
      rules: [rule({ alertType: 'span' })],
    });
    for (const el of screen.getAllByTestId('metric-value')) expect(el.textContent).not.toContain('~');
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
  });

  it('says when more groups existed than the rule tracks', () => {
    mount({ alerts: [spanRow('count', 120, { groups_capped: true })], rules: [rule({ alertType: 'span' })] });
    expect(screen.getByTestId('groups-capped')).toHaveTextContent(/more groups/i);
  });

  it('shows no cap note without the flag', () => {
    mount({ alerts: [spanRow('count', 120)], rules: [rule({ alertType: 'span' })] });
    expect(screen.queryByTestId('groups-capped')).toBeNull();
  });
});
