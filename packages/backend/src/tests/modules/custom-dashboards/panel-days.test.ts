import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { createTestContext, createTestLog, createTestSpan } from '../../helpers/factories.js';
import { fetchPanelData } from '../../../modules/custom-dashboards/panel-data-service.js';

// Around the day Europe/Rome loses an hour (29 March 2026).
const NOW = new Date('2026-03-31T12:00:00Z');

type Series = { dayZone?: string; series: Array<Record<string, number | string>> };

describe('daily panels in the viewer time zone', () => {
  let projectId: string;
  let organizationId: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const table of ['logs', 'spans', 'detection_events', 'alert_history', 'alert_rules', 'api_keys',
      'organization_members', 'projects', 'organizations', 'sessions', 'users'] as const) {
      await db.deleteFrom(table).execute();
    }
    const ctx = await createTestContext();
    projectId = ctx.project.id;
    organizationId = ctx.organization.id;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const fetch = (config: Record<string, unknown>, timeZone?: string) =>
    fetchPanelData(
      { title: 'Panel', projectId, ...config } as never,
      { organizationId, userId: 'test-user', timeZone },
    ) as Promise<Series>;

  const log = (time: string, level: 'info' | 'error' = 'info') =>
    createTestLog({ projectId, level, time: new Date(time) });

  const timeSeries = { type: 'time_series', interval: '30d', source: 'logs', levels: ['info', 'error'] };

  const on = (data: Series, time: string, field = 'total') =>
    data.series.find((p) => p.time === new Date(time).toISOString())?.[field];

  it('cuts days at local midnight, one of them 23 hours long', async () => {
    await log('2026-03-28T22:59:00Z'); // 28 March in Rome
    await log('2026-03-28T23:00:00Z'); // 29 March
    await log('2026-03-29T21:59:00Z', 'error'); // 29 March
    await log('2026-03-29T22:00:00Z'); // 30 March

    const data = await fetch(timeSeries, 'Europe/Rome');

    expect(data.dayZone).toBe('Europe/Rome');
    expect(on(data, '2026-03-27T23:00:00Z')).toBe(1);
    expect(on(data, '2026-03-28T23:00:00Z')).toBe(2);
    expect(on(data, '2026-03-29T22:00:00Z')).toBe(1);
  });

  it('cuts days of a zone with 30 minutes', async () => {
    await log('2026-03-29T18:29:00Z');
    await log('2026-03-29T18:31:00Z');

    const data = await fetch(timeSeries, 'Asia/Kolkata');

    expect(data.dayZone).toBe('Asia/Kolkata');
    expect(on(data, '2026-03-28T18:30:00Z')).toBe(1);
    expect(on(data, '2026-03-29T18:30:00Z')).toBe(1);
  });

  it('leaves UTC viewers on UTC days', async () => {
    await log('2026-03-29T23:00:00Z');
    const data = await fetch(timeSeries);
    expect(data.dayZone).toBe('UTC');
    expect(on(data, '2026-03-29T00:00:00Z')).toBe(1);
  });

  it('answers two zones differently for the same panel', async () => {
    await log('2026-03-29T23:00:00Z');
    const [rome, newYork] = await Promise.all([
      fetch(timeSeries, 'Europe/Rome'),
      fetch(timeSeries, 'America/New_York'),
    ]);
    expect(on(rome, '2026-03-29T22:00:00Z')).toBe(1);
    expect(on(newYork, '2026-03-29T04:00:00Z')).toBe(1);
  });

  it('gives activity its spans by local day, and UTC days to a zone spans cannot follow', async () => {
    await log('2026-03-29T23:00:00Z', 'error');
    await createTestSpan({ projectId, organizationId, startTime: new Date('2026-03-29T23:30:00Z') });
    const activity = { type: 'activity_overview', timeRange: '7d', series: ['logs', 'log_errors', 'spans'] };

    const rome = await fetch(activity, 'Europe/Rome');
    expect(rome.dayZone).toBe('Europe/Rome');
    expect(on(rome, '2026-03-29T22:00:00Z', 'logs')).toBe(1);
    expect(on(rome, '2026-03-29T22:00:00Z', 'log_errors')).toBe(1);
    expect(on(rome, '2026-03-29T22:00:00Z', 'spans')).toBe(1);

    expect((await fetch(activity, 'Asia/Kolkata')).dayZone).toBe('UTC');
    expect((await fetch({ ...activity, series: ['logs'] }, 'Asia/Kolkata')).dayZone).toBe('Asia/Kolkata');
  });

  it('gives trace volume by local day and keeps latency percentiles on UTC days', async () => {
    await createTestSpan({ projectId, organizationId, startTime: new Date('2026-03-29T23:30:00Z'), durationMs: 200 });
    const trace = (type: string, zone: string) => fetch({ type, timeRange: '7d', serviceName: null }, zone);

    const volume = await trace('trace_volume', 'Europe/Rome');
    expect(volume.dayZone).toBe('Europe/Rome');
    expect(volume.series.map((p) => p.time)).toEqual(['2026-03-29T22:00:00.000Z']);

    const latency = await trace('trace_latency', 'Europe/Rome');
    expect(latency.dayZone).toBe('UTC');
    expect(latency.series.map((p) => p.time)).toEqual(['2026-03-29T00:00:00.000Z']);

    expect((await trace('trace_volume', 'Asia/Kolkata')).dayZone).toBe('UTC');
  });

  // NOW minus 30 days is 1 March at 12:00 UTC, minus 7 days 24 March at 12:00.
  it('keeps the day the window starts inside, counted from there and marked', async () => {
    await log('2026-03-01T11:00:00Z'); // before the window
    await log('2026-03-01T13:00:00Z');
    for (const zone of [undefined, 'Europe/Rome']) {
      const data = await fetch(timeSeries, zone);
      expect(data.series[0], zone).toMatchObject({ total: 1, partial: true });
      expect(data.series.slice(1).some((p) => 'partial' in p), zone).toBe(false);
    }
  });

  it('does the same for activity, on UTC days and local ones', async () => {
    await log('2026-03-24T11:00:00Z');
    await log('2026-03-24T13:00:00Z');
    await createTestSpan({ projectId, organizationId, startTime: new Date('2026-03-24T13:10:00Z') });
    const activity = { type: 'activity_overview', timeRange: '7d', series: ['logs', 'spans'] };
    for (const zone of [undefined, 'Europe/Rome']) {
      const data = await fetch(activity, zone);
      expect(data.series[0], zone).toMatchObject({ logs: 1, spans: 1, partial: true });
    }
  });
});
