import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createConformanceReservoir, isConformanceRequired, resolveSubject } from '../../conformance/index.js';
import type { Reservoir } from '../../client.js';

const DATABASE = process.env.RESERVOIR_CH_DURATION_DATABASE ?? 'ch_trace_duration_conformance';
const CH_URL = `http://default:@localhost:18123/${DATABASE}`;

const PROJECT = 'proj-ch-duration';
const DAY = 86_400_000;
const START = new Date('2026-01-01T00:00:00.000Z');
const range = { projectId: PROJECT, from: new Date(START.getTime() - DAY), to: new Date(START.getTime() + DAY) };

let subject: Reservoir | null = null;

beforeAll(async () => {
  subject = await resolveSubject(
    'clickhouse',
    () => createConformanceReservoir('clickhouse', { ...process.env, RESERVOIR_CLICKHOUSE_URL: CH_URL }),
    isConformanceRequired(),
  );
  if (!subject) return;
  const trace = (traceId: string, days: number) => ({
    traceId,
    organizationId: 'org-ch-duration',
    projectId: PROJECT,
    serviceName: 'api',
    startTime: START,
    endTime: new Date(START.getTime() + days * DAY),
    durationMs: days * DAY,
    spanCount: 1,
    error: false,
  });
  // 60 days is past what the UInt32 alias of the table holds.
  await subject.upsertTrace(trace('long', 60));
  await subject.upsertTrace(trace('short', 1));
}, 60_000);

afterAll(async () => {
  if (subject) await subject.close();
});

describe('a trace longer than 49.7 days', () => {
  it('reads, sorts, filters and totals with its real duration', async () => {
    if (!subject) return;
    const rows = (await subject.queryTraces({ ...range, sortBy: 'duration', sortOrder: 'desc' })).traces;
    expect(rows.map((t) => [t.traceId, t.durationMs])).toEqual([['long', 60 * DAY], ['short', DAY]]);
    expect((await subject.queryTraces({ ...range, minDurationMs: 50 * DAY })).traces.map((t) => t.traceId)).toEqual(['long']);
    expect((await subject.getTraceById('long', PROJECT))?.durationMs).toBe(60 * DAY);
    const stats = await subject.getTraceStats(range);
    expect([stats.maxDurationMs, stats.avgDurationMs]).toEqual([60 * DAY, 30.5 * DAY]);
  });
});
