import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { createTestContext } from '../../helpers/factories.js';

// Mock reservoir to simulate ClickHouse engine - the activity_overview fetcher
// has a non-Timescale branch that goes through reservoir.aggregate() instead of
// hitting the logs_*_stats continuous aggregates / raw `logs` hypertable.
vi.mock('../../../database/reservoir.js', () => {
  return {
    reservoir: {
      getEngineType: vi.fn(() => 'clickhouse'),
      aggregate: vi.fn(async () => ({ timeseries: [], total: 0 })),
      getSpanTimeseries: vi.fn(async () => []),
    },
  };
});

// Import AFTER the mock so the module under test picks up the mocked reservoir.
import { fetchPanelData } from '../../../modules/custom-dashboards/panel-data-service.js';
import { reservoir } from '../../../database/reservoir.js';

describe('activity_overview fetcher - non-Timescale path', () => {
  let projectId: string;
  let organizationId: string;

  beforeEach(async () => {
    // Clean tables touched by the fetcher / its auth check.
    await db.deleteFrom('alert_history').execute();
    await db.deleteFrom('alert_rules').execute();
    await db.deleteFrom('detection_events').execute();
    await db.deleteFrom('api_keys').execute();
    await db.deleteFrom('organization_members').execute();
    await db.deleteFrom('projects').execute();
    await db.deleteFrom('organizations').execute();
    await db.deleteFrom('sessions').execute();
    await db.deleteFrom('users').execute();

    const ctx = await createTestContext();
    projectId = ctx.project.id;
    organizationId = ctx.organization.id;

    vi.clearAllMocks();
    vi.mocked(reservoir.getEngineType).mockReturnValue('clickhouse');
    vi.mocked(reservoir.aggregate).mockResolvedValue({ timeseries: [], total: 0 });
    vi.mocked(reservoir.getSpanTimeseries).mockResolvedValue([]);
  });

  it('routes the logs query through reservoir.aggregate on ClickHouse', async () => {
    // One bucket aligned to the current hour with mixed levels.
    const bucket = new Date();
    bucket.setUTCMinutes(0, 0, 0);
    vi.mocked(reservoir.aggregate).mockResolvedValue({
      timeseries: [
        {
          bucket,
          total: 42,
          byLevel: { debug: 0, info: 30, warn: 8, error: 3, critical: 1 },
        },
      ],
      total: 42,
    });

    const result = (await fetchPanelData(
      {
        type: 'activity_overview',
        title: 'Activity',
        projectId,
        timeRange: '24h',
        series: ['logs', 'log_errors'],
      },
      { organizationId, userId: 'test-user' },
    )) as {
      series: Array<{ time: string; logs: number; log_errors: number }>;
      bucket: string;
    };

    expect(reservoir.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: [projectId],
        interval: '1h',
      }),
    );
    expect(result.bucket).toBe('hour');

    const hit = result.series.find((s) => new Date(s.time).getTime() === bucket.getTime());
    expect(hit).toBeDefined();
    expect(hit!.logs).toBe(42);
    // error + critical = 3 + 1 = 4
    expect(hit!.log_errors).toBe(4);
  });

  it('uses 1d interval for the 7d window', async () => {
    vi.mocked(reservoir.aggregate).mockResolvedValue({ timeseries: [], total: 0 });

    await fetchPanelData(
      {
        type: 'activity_overview',
        title: 'Activity',
        projectId,
        timeRange: '7d',
        series: ['logs'],
      },
      { organizationId, userId: 'test-user' },
    );

    expect(reservoir.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ interval: '1d' }),
    );
  });

  it('keeps the panel rendering with zero logs/spans when reservoir.aggregate rejects', async () => {
    vi.mocked(reservoir.aggregate).mockRejectedValue(new Error('clickhouse down'));

    const result = (await fetchPanelData(
      {
        type: 'activity_overview',
        title: 'Activity',
        projectId,
        timeRange: '24h',
        series: ['logs', 'log_errors'],
      },
      { organizationId, userId: 'test-user' },
    )) as { series: Array<{ logs: number; log_errors: number }> };

    expect(result.series.every((s) => s.logs === 0 && s.log_errors === 0)).toBe(true);
  });

  it('fills spans/span_errors from the reservoir span timeseries on non-Timescale', async () => {
    const hour = new Date();
    hour.setUTCMinutes(0, 0, 0);
    vi.mocked(reservoir.aggregate).mockResolvedValue({
      timeseries: [{ bucket: hour, total: 10, byLevel: { debug: 0, info: 10, warn: 0, error: 0, critical: 0 } }],
      total: 10,
    });
    vi.mocked(reservoir.getSpanTimeseries).mockResolvedValue([
      { time: hour, spanCount: 120.4, errorCount: 7, p50: 3, p95: 40, p99: 90, estimated: true },
    ]);

    const result = (await fetchPanelData(
      {
        type: 'activity_overview',
        title: 'Activity',
        projectId,
        timeRange: '24h',
        series: ['logs', 'spans', 'span_errors'],
      },
      { organizationId, userId: 'test-user' },
    )) as { series: Array<{ time: string; logs: number; spans: number; span_errors: number }> };

    expect(reservoir.getSpanTimeseries).toHaveBeenCalledWith(
      expect.objectContaining({ projectIds: [projectId], bucket: 'hour' }),
    );
    const hit = result.series.find((s) => new Date(s.time).getTime() === hour.getTime());
    expect(hit).toMatchObject({ logs: 10, spans: 120, span_errors: 7 });
    expect(result.series.filter((s) => s !== hit).every((s) => s.spans === 0 && s.span_errors === 0)).toBe(true);
  });

  it('does not read spans when no span series is enabled', async () => {
    await fetchPanelData(
      { type: 'activity_overview', title: 'Activity', projectId, timeRange: '24h', series: ['logs'] },
      { organizationId, userId: 'test-user' },
    );
    expect(reservoir.getSpanTimeseries).not.toHaveBeenCalled();
  });

  it('keeps the span series at zero when the span timeseries rejects', async () => {
    vi.mocked(reservoir.getSpanTimeseries).mockRejectedValue(new Error('clickhouse down'));
    const result = (await fetchPanelData(
      { type: 'activity_overview', title: 'Activity', projectId, timeRange: '7d', series: ['spans', 'span_errors'] },
      { organizationId, userId: 'test-user' },
    )) as { series: Array<{ spans: number; span_errors: number }>; bucket: string };
    expect(result.bucket).toBe('day');
    expect(result.series.every((s) => s.spans === 0 && s.span_errors === 0)).toBe(true);
  });
});
