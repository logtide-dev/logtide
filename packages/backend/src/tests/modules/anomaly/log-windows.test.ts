import { describe, it, expect, beforeEach } from 'vitest';
import { sql } from 'kysely';
import type { LogLevel } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { readableUntil, readLogWindows, sinceFirstSeen, SETTLE_MS } from '../../../modules/anomaly/log-windows.js';
import { WINDOW_MS } from '../../../modules/anomaly/types.js';
import { createTestContext, createTestProject } from '../../helpers/index.js';

const DAY = 24 * 60 * 60 * 1000;

describe('window bounds', () => {
  it('reads a window only once it has settled', () => {
    expect(SETTLE_MS).toBeGreaterThan(5 * 60 * 1000);
    expect(readableUntil(new Date('2026-11-02T12:21:59Z'))).toEqual(new Date('2026-11-02T12:00:00Z'));
    expect(readableUntil(new Date('2026-11-02T12:22:00Z'))).toEqual(new Date('2026-11-02T12:15:00Z'));
  });

  it('takes what comes before the first log as unknown, not as silence', () => {
    const windows = [0, 0, 3, 0].map((total, i) => ({ start: new Date(i * WINDOW_MS), total, errors: 0 }));
    expect(sinceFirstSeen(windows)).toEqual(windows.slice(2));
    expect(sinceFirstSeen(windows.slice(0, 2))).toEqual([]);
  });
});

describe('readLogWindows', () => {
  let projectId: string;
  const end = Math.floor((Date.now() - 60 * 60 * 1000) / WINDOW_MS) * WINDOW_MS;
  const start = end - 8 * WINDOW_MS;

  beforeEach(async () => {
    const ctx = await createTestContext();
    projectId = ctx.project.id;
    const other = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const row = (project_id: string, service: string, level: LogLevel, at: number) => ({
      project_id,
      service,
      level,
      message: 'm',
      time: new Date(at),
    });
    await db
      .insertInto('logs')
      .values([
        row(projectId, 'api', 'info', start),
        row(projectId, 'api', 'error', start + 60_000),
        row(projectId, 'api', 'critical', start + WINDOW_MS - 1),
        row(projectId, 'api', 'warn', start + 2 * WINDOW_MS),
        row(projectId, 'worker', 'info', start + 3 * WINDOW_MS + 5),
        row(projectId, 'ignored', 'info', start),
        row(other.id, 'api', 'info', start),
        // at the excluded end
        row(projectId, 'api', 'info', end),
      ])
      .execute();
    await sql`CALL refresh_continuous_aggregate('logs_minute_stats', NULL, NULL)`.execute(db);
  });

  const params = () => ({ projectId, services: ['api', 'worker', 'gone'], from: new Date(start + 1000), to: new Date(end + 1000) });
  const counts = (windows: { total: number; errors: number }[]) => windows.map((w) => [w.total, w.errors]);
  const none = [0, 0];

  it('counts logs and errors per service and window, zero where there were none', async () => {
    const result = await readLogWindows(params());
    expect([...result.keys()]).toEqual(['api', 'worker', 'gone']);
    expect(result.get('api')![0].start).toEqual(new Date(start));
    expect(counts(result.get('api')!)).toEqual([[3, 2], none, [1, 0], none, none, none, none, none]);
    expect(counts(result.get('worker')!)).toEqual([none, none, none, [1, 0], none, none, none, none]);
    expect(counts(result.get('gone')!)).toEqual(Array(8).fill(none));
  });

  it('gets the same from the histogram of the other engines', async () => {
    expect(await readLogWindows(params(), { engine: 'clickhouse', db, reservoir })).toEqual(await readLogWindows(params()));
  });

  it('splits a long range into reads the histogram accepts', async () => {
    const reads: number[] = [];
    const result = await readLogWindows(
      { projectId, services: ['api'], from: new Date(end - 35 * DAY), to: new Date(end) },
      {
        engine: 'mongodb',
        db,
        reservoir: {
          histogram: (p) => {
            reads.push((p.to.getTime() - p.from.getTime()) / WINDOW_MS);
            return reservoir.histogram(p);
          },
        },
      },
    );
    expect(Math.max(...reads)).toBeLessThanOrEqual(1000);
    expect(reads.reduce((a, b) => a + b, 0)).toBe(35 * 96);
    expect(result.get('api')!.reduce((sum, w) => sum + w.total, 0)).toBe(4);
  });

  it('reads nothing for no services', async () => {
    expect((await readLogWindows({ ...params(), services: [] })).size).toBe(0);
  });
});
