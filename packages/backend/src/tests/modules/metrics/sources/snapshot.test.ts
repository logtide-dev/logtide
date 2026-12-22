import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetricRecord } from '@logtide/reservoir';
import { db } from '../../../../database/index.js';
import { reservoir } from '../../../../database/reservoir.js';
import { createTestContext, createTestProject } from '../../../helpers/index.js';
import { metricsService } from '../../../../modules/metrics/service.js';
import { retentionService } from '../../../../modules/retention/index.js';
import { backfillMetricSources } from '../../../../modules/metrics/sources/backfill.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { sql } from 'kysely';
import { pool } from '../../../../database/connection.js';
import { STORAGE_ENGINE } from '../../../../database/storage-config.js';
import {
  flushMetricSources,
  metricSourcesSize,
  noteMetricSources,
  pruneMetricSources,
  resetMetricSources,
  RUN_GAP_MS,
  SOURCE_MAX_ENTRIES,
  SOURCE_WRITE_MS,
  startMetricSources,
  stopMetricSources,
} from '../../../../modules/metrics/sources/registry.js';
import { loadSourceSnapshot, TAIL_MS, type SourceScope } from '../../../../modules/metrics/sources/snapshot.js';
import { getHostDetail, getServiceDetail, listSourceIndex, listSources } from '../../../../modules/metrics/sources/service.js';

// Two days of history filled in hour by hour, per test.
vi.setConfig({ testTimeout: 120_000 });

const MIN = 60_000;
const HOUR = 60 * MIN;

type Point = [minutesAgo: number, host: string | null, service: string | null, metric: string];

/** Every point of the story, every few minutes over ten hours. */
function story(project: 'a' | 'b'): Point[] {
  const out: Point[] = [];
  const every = (step: number, from: number, to: number, ...who: [string | null, string | null, string]) => {
    for (let m = from; m >= to; m -= step) out.push([m, ...who]);
  };
  if (project === 'a') {
    every(5, 600, 1, 'pve1', 'agent', 'system.cpu.utilization.total');
    every(5, 600, 2, 'pve1', 'agent', 'hw.memory.size');
    // Sent rarely, and never in the newest minutes.
    every(50, 590, 20, 'pve1', 'exporter', 'pve.up');
    every(5, 600, 1, 'web', 'agent', 'system.cpu.utilization.total');
    every(5, 600, 1, 'web', 'shop', 'app.requests');
    every(5, 600, 1, 'web', 'shop', 'app.errors');
    // Silent for three hours, then back.
    every(5, 600, 420, 'nas', 'agent', 'system.memory.utilization');
    every(5, 240, 3, 'nas', 'agent', 'system.memory.utilization');
    // Gone four hours ago.
    every(5, 600, 245, 'db', 'agent', 'system.cpu.utilization.total');
    every(5, 600, 245, 'db', 'postgres', 'pg.connections');
    // One point only, a host alone, a service alone.
    out.push([333, 'once', null, 'app.deploy']);
    every(30, 600, 1, null, 'cron', 'job.runs');
  } else {
    // The same host in another project, with a service of its own.
    every(5, 600, 1, 'pve1', 'backup', 'app.backup.size');
    every(5, 600, 1, 'pve1', 'agent', 'system.memory.utilization');
  }
  return out;
}

let now: number;

function records(points: Point[], projectId: string, organizationId: string): MetricRecord[] {
  return points.map(([ago, host, service, metricName]) => ({
    time: new Date(now - ago * MIN),
    organizationId,
    projectId,
    metricName,
    metricType: 'gauge',
    value: 1,
    serviceName: service ?? 'unknown',
    attributes: {},
    resourceAttributes: { ...(host ? { 'host.name': host } : {}), ...(service ? { 'service.name': service } : {}), 'os.type': 'linux' },
    hasExemplars: false,
  })) as unknown as MetricRecord[];
}

async function fillHistory(): Promise<void> {
  while ((await backfillMetricSources(now)) !== null);
}

/** The answers a read of every point gives, from the engine calls the pages used before. */
async function fromPoints(scope: SourceScope) {
  const ask = (key: string, coKey: string, excludeMetricPrefixes?: string[]) =>
    reservoir
      .getMetricSources({
        organizationId: scope.organizationId, projectId: scope.projectIds, from: scope.from, to: scope.to,
        key, coKeys: [coKey], excludeMetricPrefixes, limit: 5000,
      })
      .then((r) => r.sources.map(({ pointCount: _points, ...s }) => s));
  const names = (key: string, value: string) =>
    reservoir
      .getMetricNames({
        organizationId: scope.organizationId, projectId: scope.projectIds, from: scope.from, to: scope.to,
        filters: [{ scope: 'resource', key, op: 'eq', values: [value] }],
      })
      .then((r) => r.names.map((n) => n.name).sort());
  return { hosts: await ask('host.name', 'service.name'), services: await ask('service.name', 'host.name', ['system.', 'hw.']), names };
}

async function expectSameAnswers(scope: SourceScope, what: string): Promise<void> {
  const expected = await fromPoints(scope);
  const all = await loadSourceSnapshot(scope);
  expect(all.sources('host.name', { coKey: 'service.name' }), `${what}: hosts`).toEqual(expected.hosts);
  expect(all.sources('service.name', { coKey: 'host.name', excludeHostMetrics: true }), `${what}: services`).toEqual(expected.services);
  for (const host of ['pve1', 'web', 'nas', 'db', 'once', 'ghost']) {
    const one = await loadSourceSnapshot(scope, { key: 'host.name', value: host });
    const own = expected.hosts.filter((h) => h.value === host);
    expect(one.sources('host.name', { coKey: 'service.name', only: host }), `${what}: host ${host}`).toEqual(own);
    expect(one.metricNames('host.name', host), `${what}: names of ${host}`).toEqual(await expected.names('host.name', host));
    // Whether a service of the host is a real one depends on every host.
    const real = new Set(one.sources('service.name', { excludeHostMetrics: true }).map((s) => s.value));
    for (const s of own[0]?.co['service.name'] ?? []) {
      expect(real.has(s), `${what}: ${s} on ${host}`).toBe(expected.services.some((x) => x.value === s));
    }
  }
  for (const service of ['agent', 'shop', 'postgres', 'cron', 'backup']) {
    const one = await loadSourceSnapshot(scope, { key: 'service.name', value: service });
    expect(one.sources('service.name', { coKey: 'host.name', excludeHostMetrics: true, only: service }), `${what}: service ${service}`).toEqual(
      expected.services.filter((s) => s.value === service),
    );
    expect(one.metricNames('service.name', service), `${what}: names of ${service}`).toEqual(await expected.names('service.name', service));
  }
}

const holes = () => db.selectFrom('metric_source_holes').selectAll().orderBy('hole_to', 'desc').execute();

const runs = (projectId: string) =>
  db.selectFrom('metric_sources').selectAll().where('project_id', '=', projectId).orderBy('metric_name').orderBy('first_seen_at').execute();

describe('metric sources', () => {
  let org: string;
  let a: string;
  let b: string;
  let other: { org: string; project: string };
  const scope = (fromAgo: number, toAgo: number, projectIds = [a, b]): SourceScope => ({
    organizationId: org, projectIds, from: new Date(now - fromAgo * MIN), to: new Date(now - toAgo * MIN),
  });
  const state = () => db.selectFrom('metric_sources_state').selectAll().executeTakeFirst();

  beforeEach(async () => {
    vi.restoreAllMocks();
    resetMetricSources();
    // The timer left by an earlier test would write a heartbeat at any moment (with nothing to write it is alive).
    await stopMetricSources();
    await db.deleteFrom('metric_sources_state').execute();
    await db.deleteFrom('metric_source_holes').execute();
    now = Date.now();
    const ctx = await createTestContext();
    org = ctx.organization.id;
    a = ctx.project.id;
    b = (await createTestProject({ organizationId: org, userId: ctx.user.id })).id;
    const ctx2 = await createTestContext();
    other = { org: ctx2.organization.id, project: ctx2.project.id };
    // The history goes as far back as the longest retention.
    await db.updateTable('organizations').set({ retention_days: 2 }).execute();
    await reservoir.ingestMetrics([
      ...records(story('a'), a, org),
      ...records(story('b'), b, org),
      ...records([[3, 'pve1', 'secret', 'app.secret'], [300, 'hidden', 'secret', 'app.secret']], other.project, other.org),
    ]);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    resetMetricSources();
    // The timer left by an earlier test would write a heartbeat at any moment (with nothing to write it is alive).
    await stopMetricSources();
    await db.deleteFrom('metric_sources_state').execute();
  });

  const WINDOWS: Array<[string, number, number]> = [
    ['everything, live', 700, 0],
    ['one hour, live', 60, 0],
    ['shorter than the tail', 5, 0],
    ['in the past', 500, 300],
    ['inside the silence of nas', 400, 260],
    ['ends inside the silence', 600, 300],
    ['a few minutes in the past', 303, 299],
    ['between two points of a rare metric', 35, 25],
    ['around the last point of db', 250, 200],
    ['before everything', 900, 800],
  ];

  it('gives the answers of a read of every point, before, during and after the history is filled in', async () => {
    for (const [what, from, to] of WINDOWS) await expectSameAnswers(scope(from, to), `nothing filled in, ${what}`);
    // The first call finds where the history starts (the newest point), then an hour each.
    for (let i = 0; i < 4; i++) await backfillMetricSources(now);
    expect(new Date((await state())!.covered_from!).getTime()).toBe(now - 3 * HOUR);
    for (const [what, from, to] of WINDOWS) await expectSameAnswers(scope(from, to), `three hours filled in, ${what}`);
    await fillHistory();
    for (const [what, from, to] of WINDOWS) {
      await expectSameAnswers(scope(from, to), `all filled in, ${what}`);
      await expectSameAnswers(scope(from, to, [b]), `all filled in, one project, ${what}`);
    }
  });

  it('gives them for what comes in too, written or not', async () => {
    await fillHistory();
    // A host that comes back, a new one, late points of an old day part, all through the ingest path.
    const fresh = records(
      [[1, 'db', 'postgres', 'pg.connections'], [2, 'new', 'agent', 'system.uptime'], [2, 'new', 'shop', 'app.requests'], [500, 'late', 'shop', 'app.requests'], [200, 'late', 'shop', 'app.requests']],
      a, org,
    );
    await metricsService.ingestMetrics(fresh, a, org);
    await expectSameAnswers(scope(60, 0), 'not written yet');
    await flushMetricSources();
    for (const [what, from, to] of WINDOWS) await expectSameAnswers(scope(from, to), `written, ${what}`);
    const late = (await runs(a)).filter((r) => r.host_name === 'late');
    expect(late).toHaveLength(2);
  });

  it('never reads more than the newest minutes of the points once filled in', async () => {
    await fillHistory();
    const series = vi.spyOn(reservoir, 'getMetricSourceSeries');
    const full = [vi.spyOn(reservoir, 'getMetricSources'), vi.spyOn(reservoir, 'getMetricNames')];
    // Metrics sent often: the live window of a day needs the tail alone.
    const day = { organizationId: org, projectIds: [b], from: new Date(now - 24 * HOUR), to: new Date() };
    for (const [what, page] of [
      ['host', () => getHostDetail(day, 'pve1')],
      ['service', () => getServiceDetail(day, 'backup')],
      ['list', () => listSources(day)],
      ['index', () => listSourceIndex(day)],
    ] as const) {
      series.mockClear();
      expect(await page(), what).toBeTruthy();
      expect(series, what).toHaveBeenCalledTimes(1);
      const { from, to } = series.mock.calls[0][0];
      expect(to.getTime() - from.getTime(), what).toBeLessThanOrEqual(TAIL_MS);
    }
    // A window that ends in the past reads at most one more stretch, whatever its length.
    series.mockClear();
    await listSourceIndex(scope(600, 100));
    expect(series.mock.calls.length).toBeLessThanOrEqual(2);
    for (const [p] of series.mock.calls) expect(p.to.getTime() - p.from.getTime()).toBeLessThanOrEqual(RUN_GAP_MS);
    for (const spy of full) expect(spy).not.toHaveBeenCalled();
  });

  it('host page: services that only run agents are left out, the other project is in', async () => {
    await fillHistory();
    const detail = await getHostDetail(scope(700, 0), 'pve1');
    expect(detail).toMatchObject({ projectIds: [a, b].sort(), services: ['backup', 'exporter'], metricCount: 5, status: 'ok' });
    expect(detail!.metricNames).toEqual(['app.backup.size', 'hw.memory.size', 'pve.up', 'system.cpu.utilization.total', 'system.memory.utilization']);
    expect((await getHostDetail(scope(700, 0), 'db'))!.status).toBe('stale');
    expect(await getHostDetail(scope(700, 0), 'ghost')).toBeNull();
  });

  it('keeps organizations apart', async () => {
    await fillHistory();
    const mine = await listSources(scope(700, 0));
    expect(JSON.stringify(mine)).not.toContain('secret');
    expect(JSON.stringify(mine)).not.toContain('hidden');
    // Even if a project of another organization got into the scope.
    const mixed = await loadSourceSnapshot({ ...scope(700, 0), projectIds: [other.project] });
    expect(mixed.sources('host.name')).toEqual([]);
    const theirs = await loadSourceSnapshot({ organizationId: other.org, projectIds: [other.project], from: new Date(now - 24 * HOUR), to: new Date(now) });
    expect(theirs.sources('host.name').map((h) => h.value)).toEqual(['hidden', 'pve1']);
  });

  it('writes a known source every few minutes, a new one at once, and extends its row', async () => {
    const point = (ago: number, host = 'h') => records([[ago, host, 's', 'm']], a, org);
    noteMetricSources(point(0), a);
    expect(await flushMetricSources({ now })).toBe(1);
    noteMetricSources(point(-1), a);
    expect(await flushMetricSources({ now: now + MIN })).toBe(0);
    expect(await flushMetricSources({ now: now + SOURCE_WRITE_MS })).toBe(1);
    let rows = await runs(a);
    expect(rows).toHaveLength(1);
    expect([new Date(rows[0].first_seen_at).getTime(), new Date(rows[0].last_seen_at).getTime()]).toEqual([now, now + MIN]);
    // Another process writes the same source: still one row.
    resetMetricSources();
    noteMetricSources(point(-3), a);
    await flushMetricSources({ all: true });
    rows = await runs(a);
    expect(rows).toHaveLength(1);
    // After a silence a new row starts, and is written at once.
    noteMetricSources(point(-(RUN_GAP_MS / MIN) * 2), a);
    expect(await flushMetricSources({ now: now + 2 * SOURCE_WRITE_MS })).toBe(1);
    expect(await runs(a)).toHaveLength(2);
  });

  it('keeps what a failed write did not store, and skips what it cannot store', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const transaction = vi.spyOn(db, 'transaction').mockImplementationOnce(() => {
      throw new Error('database down');
    });
    noteMetricSources(records([[0, 'h', 's', 'm'], [0, 'x'.repeat(5000), 's', 'm'], [0, 'nul\0', 's', 'm'], [0, null, null, 'm']], a, org), a);
    noteMetricSources([{ time: new Date(NaN), metricName: 'm', resourceAttributes: { 'host.name': 'bad' } }], a);
    expect(await flushMetricSources()).toBe(0);
    expect(error).toHaveBeenCalled();
    transaction.mockRestore();
    expect(await flushMetricSources()).toBe(1);
    expect((await runs(a)).map((r) => r.host_name)).toEqual(['h']);
  });

  it('a deleted project does not hold back the others', async () => {
    noteMetricSources(records([[0, 'h', 's', 'm']], a, org), '00000000-0000-4000-8000-00000000dead');
    noteMetricSources(records([[0, 'h', 's', 'm']], a, org), a);
    await flushMetricSources();
    expect(await runs(a)).toHaveLength(1);
    await db.deleteFrom('metrics').where('project_id', '=', a).execute();
    await db.deleteFrom('projects').where('id', '=', a).execute();
    expect(await runs(a)).toHaveLength(0);
  });

  it('retention takes the sources with the points', async () => {
    await fillHistory();
    const day = 24 * HOUR;
    await db.updateTable('metric_sources').set({ first_seen_at: new Date(now - 3 * day) }).where('host_name', '=', 'web').execute();
    await db
      .updateTable('metric_sources')
      .set({ first_seen_at: new Date(now - 3 * day), last_seen_at: new Date(now - 2 * day) })
      .where('host_name', '=', 'once')
      .execute();
    await retentionService.executeRetentionForOrganization(org, 1, 'org');
    const rows = await runs(a);
    expect(rows.some((r) => r.host_name === 'once')).toBe(false);
    const web = rows.filter((r) => r.host_name === 'web');
    expect(web).toHaveLength(3);
    for (const r of web) expect(new Date(r.first_seen_at).getTime()).toBeGreaterThan(now - day - MIN);
  });

  it('one worker at a time, and a change of engine starts over', async () => {
    await backfillMetricSources(now);
    await db.updateTable('metric_sources_state').set({ lease_until: new Date(now + MIN) }).execute();
    expect(await backfillMetricSources(now)).toBeNull();
    await db.updateTable('metric_sources_state').set({ lease_until: null, engine: 'other' }).execute();
    await expectSameAnswers(scope(700, 0), 'rows of another engine');
    await db.insertInto('metric_sources').values({ project_id: a, host_name: 'old', service_name: '', metric_name: 'm', first_seen_at: new Date(now), last_seen_at: new Date(now) }).execute();
    await backfillMetricSources(now);
    expect((await runs(a)).some((r) => r.host_name === 'old')).toBe(false);
    expect(new Date((await state())!.covered_from!).getTime()).toBe(now);
    await backfillMetricSources(now);
    expect(new Date((await state())!.covered_from!).getTime()).toBe(now - HOUR);
  });

  it('a slice that fails is tried again, smaller', async () => {
    const read = vi.spyOn(reservoir, 'getMetricSourceSeries').mockRejectedValueOnce(new Error('statement timeout'));
    await expect(backfillMetricSources(now)).rejects.toThrow('statement timeout');
    expect((await state())!.covered_from).toBeNull();
    expect((await state())!.lease_until).toBeNull();
    await backfillMetricSources(now);
    await backfillMetricSources(now);
    expect(read.mock.calls[2][0].from.getTime()).toBe(now - HOUR / 2);
    expect(new Date((await state())!.covered_from!).getTime()).toBe(now - HOUR / 2);
    read.mockRestore();
    await fillHistory();
    await expectSameAnswers(scope(700, 0), 'after a failure');
  });

  // ---------------------------------------------------------------------------
  // Review of 66b3d586
  // ---------------------------------------------------------------------------

  it('I1: a source back after a silence has the newest point of a window that ends in the past', async () => {
    const back: Point[] = [];
    for (let m = 600; m >= 400; m -= 20) back.push([m, 'back', 'agent', 'system.cpu.utilization.total']);
    for (let m = 260; m >= 0; m -= 20) back.push([m, 'back', 'agent', 'system.cpu.utilization.total']);
    const points = records(back, a, org);
    await reservoir.ingestMetrics(points);
    // Written by ingestion, oldest row first, then the history.
    noteMetricSources([...records(story('a'), a, org), ...points], a);
    noteMetricSources(records(story('b'), b, org), b);
    await flushMetricSources({ all: true });
    // The table vouches for every time; filling in the history would also rewrite the rows, in another order.
    await db
      .insertInto('metric_sources_state')
      .values({ id: 1, engine: STORAGE_ENGINE, covered_from: new Date(now - 48 * HOUR) })
      .onConflict((oc) => oc.column('id').doUpdateSet({ covered_from: new Date(now - 48 * HOUR) }))
      .execute();
    await expectSameAnswers(scope(500, 108), 'back after a silence');
    const [host] = (await loadSourceSnapshot(scope(500, 108))).sources('host.name', { only: 'back' });
    expect(host.lastSeen.getTime()).toBe(now - 120 * MIN);
  });

  it('I2: a write that fails puts the whole stretch back, not its two ends', async () => {
    await fillHistory();
    const queued: Point[] = [];
    for (let m = 200; m >= 20; m -= 10) queued.push([m, 'queued', 'agent', 'system.cpu.utilization.total']);
    const points = records(queued, a, org);
    await reservoir.ingestMetrics(points);
    noteMetricSources(points, a);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(db, 'transaction').mockImplementationOnce(() => {
      throw new Error('connection timeout');
    });
    await flushMetricSources({ all: true });
    await flushMetricSources({ all: true });
    const rows = (await runs(a)).filter((r) => r.host_name === 'queued');
    expect(rows.map((r) => [new Date(r.first_seen_at).getTime(), new Date(r.last_seen_at).getTime()])).toEqual([[now - 200 * MIN, now - 20 * MIN]]);
    await expectSameAnswers(scope(150, 92), 'after a failed write');
  });

  it('I3: the Sources list does not load every row into the process (200,000 short lived hosts)', async () => {
    await fillHistory();
    // Pods: one row each, alive ten minutes somewhere in the last day.
    await sql`
      INSERT INTO metric_sources (project_id, host_name, service_name, metric_name, first_seen_at, last_seen_at)
      SELECT ${a}::uuid, 'pod-' || lpad(i::text, 6, '0'), 'shop', 'app.requests',
             to_timestamp(${Math.floor(now / 1000)} - (i % 1440) * 60 - 600), to_timestamp(${Math.floor(now / 1000)} - (i % 1440) * 60)
      FROM generate_series(1, 200000) i
    `.execute(db);
    await sql`ANALYZE metric_sources`.execute(db);
    const delay = monitorEventLoopDelay({ resolution: 10 });
    const heap = process.memoryUsage().heapUsed;
    delay.enable();
    const index = await listSourceIndex({ organizationId: org, projectIds: [a, b], from: new Date(now - 24 * HOUR), to: new Date(now) });
    delay.disable();
    expect(index.hosts).toHaveLength(5000);
    expect(index.hosts.slice(0, 4).map((h) => h.name)).toEqual(['db', 'nas', 'once', 'pod-000001']);
    expect(index.services.find((s) => s.name === 'shop')!.metricCount).toBe(2);
    // The worst stall of the event loop, and what stayed on the heap.
    expect(delay.max / 1e6).toBeLessThan(250);
    expect(process.memoryUsage().heapUsed - heap).toBeLessThan(60 * 1024 * 1024);
  });

  it('M1: retention waits for the writers instead of deadlocking with them', async () => {
    const holder = await pool.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtext('metric_sources'))`);
      let done = false;
      const prune = pruneMetricSources([a], new Date(now - HOUR)).then(() => (done = true));
      await new Promise((r) => setTimeout(r, 500));
      expect(done).toBe(false);
      await holder.query(`SELECT pg_advisory_unlock(hashtext('metric_sources'))`);
      await prune;
      expect(done).toBe(true);
    } finally {
      holder.release();
    }
  });

  it('M2: many sparse points of one series are noted fast and written in a few statements', async () => {
    const sparse = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ time: new Date(now - i * 2 * HOUR), metricName: 'm', resourceAttributes: { 'host.name': 'sparse' } }));
    // The best of five: a busy machine slows some.
    const points = sparse(20_000);
    let fastest = Infinity;
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      noteMetricSources(points, b);
      fastest = Math.min(fastest, performance.now() - started);
      resetMetricSources();
    }
    expect(fastest).toBeLessThan(150);
    noteMetricSources(sparse(5_000), a);
    const transaction = vi.spyOn(db, 'transaction');
    expect(await flushMetricSources({ all: true })).toBe(5_000);
    expect(transaction.mock.calls.length).toBeLessThanOrEqual(5);
    expect((await runs(a)).filter((r) => r.host_name === 'sparse')).toHaveLength(5_000);
    // Writing them again merges with what is there.
    noteMetricSources(sparse(5_000), a);
    await flushMetricSources({ all: true });
    expect((await runs(a)).filter((r) => r.host_name === 'sparse')).toHaveLength(5_000);
  });

  it('M5: the list in memory is bounded and forgets what went quiet', async () => {
    const many = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => ({ time: new Date(now), metricName: 'm', resourceAttributes: { 'host.name': `${prefix}${i}` } }));
    noteMetricSources(many(SOURCE_MAX_ENTRIES + 10_000, 'h'), a);
    await flushMetricSources({ all: true });
    expect(metricSourcesSize()).toBeLessThanOrEqual(SOURCE_MAX_ENTRIES);
    expect(SOURCE_MAX_ENTRIES).toBeLessThanOrEqual(50_000);
    await flushMetricSources({ all: true, now: Date.now() + 2 * RUN_GAP_MS });
    expect(metricSourcesSize()).toBe(0);
  });

  it('R1: numeric names the engines print differently are not kept, and open no hole', async () => {
    await fillHistory();
    const numeric = records([[30, 'x', 'agent', 'system.uptime']], a, org).flatMap((r) =>
      [1e21, 1e-7, 42, -7, 0.5, -1.5e-8, 123456789012345680000, 2 ** 40, true].map((value) => ({ ...r, resourceAttributes: { 'host.name': value, 'service.name': 'agent' } })),
    ) as unknown as MetricRecord[];
    await reservoir.ingestMetrics(numeric);
    // One of them also sends live, and replays an old point every minute.
    for (const ago of [1, 0, 20 * 60]) {
      noteMetricSources(records([[ago, 'x', 'agent', 'm']], a, org).map((r) => ({ ...r, resourceAttributes: { 'host.name': 1.5 } })), a);
    }
    noteMetricSources(numeric, a);
    await flushMetricSources({ all: true });
    // The others keep their service only.
    expect((await runs(a)).filter((r) => r.metric_name === 'system.uptime').map((r) => r.host_name).sort()).toEqual(['', '-7', '42', 'true']);
    expect(await holes()).toEqual([]);
    expect(await backfillMetricSources(now)).toBeNull();
    // Small integers and booleans as 1.8 shows them; the others only while they send (the newest minutes).
    const expected = await fromPoints(scope(60, 20));
    const kept = new Set(['-7', '42', 'true']);
    const shown = (await loadSourceSnapshot(scope(60, 20))).sources('host.name', { coKey: 'service.name' });
    expect(shown).toEqual(expected.hosts.filter((h) => !/^[-0-9.e+]+$/i.test(h.value) || kept.has(h.value)));
    expect(shown.map((h) => h.value)).toEqual(expect.arrayContaining(['-7', '42', 'true']));
  });

  it('a service whose host.name is a decimal number is still kept, without that host', async () => {
    await fillHistory();
    const points = records([[40, 'x', 'db', 'pg.connections'], [35, 'x', 'db', 'pg.connections']], a, org).map((r) => ({
      ...r,
      resourceAttributes: { 'host.name': 1.5, 'service.name': 'db' },
    })) as unknown as MetricRecord[];
    await reservoir.ingestMetrics(points);
    noteMetricSources(points, a);
    await flushMetricSources({ all: true });
    // Outside the newest minutes of the window: from the table.
    const [expected] = (await fromPoints(scope(60, 20))).services.filter((s) => s.value === 'db');
    const [shown] = (await loadSourceSnapshot(scope(60, 20))).sources('service.name', { coKey: 'host.name', only: 'db' });
    // Everything 1.8 says about the service, apart from the host it cannot keep.
    expect(shown).toEqual({ ...expected, co: { 'host.name': [] } });
    expect(expected.co['host.name']).toEqual(['1.5']);
  });

  it('R2: when the table cannot vouch for the window the pages run the reads of 1.8, nothing heavier', async () => {
    const series = vi.spyOn(reservoir, 'getMetricSourceSeries');
    const sources = vi.spyOn(reservoir, 'getMetricSources');
    const names = vi.spyOn(reservoir, 'getMetricNames');
    const day = { organizationId: org, projectIds: [a, b], from: new Date(now - 24 * HOUR), to: new Date(now) };
    const count = async (page: () => Promise<unknown>) => {
      for (const spy of [series, sources, names]) spy.mockClear();
      await page();
      return [series.mock.calls.length, sources.mock.calls.length, names.mock.calls.length];
    };
    // Nothing filled in yet; then a hole inside the window.
    for (const what of ['not filled in', 'a hole']) {
      if (what === 'a hole') {
        await fillHistory();
        await db.insertInto('metric_source_holes').values({ hole_from: new Date(now - 5 * HOUR), hole_to: new Date(now - 4 * HOUR) }).execute();
      }
      expect(await count(() => listSources(day)), what).toEqual([0, 2, 0]);
      expect(await count(() => listSourceIndex(day)), what).toEqual([0, 2, 0]);
      expect(await count(() => getHostDetail(day, 'pve1')), what).toEqual([0, 2, 1]);
      expect(await count(() => getServiceDetail(day, 'shop')), what).toEqual([0, 1, 1]);
      await expectSameAnswers(scope(700, 0), what);
    }
    // A hole outside the window does not matter.
    expect(await count(() => listSources({ ...day, from: new Date(now - 3 * HOUR) }))).toEqual([1, 0, 0]);
  });

  it('the heartbeat stays put while the writes fail', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const beat = async () => (await state())?.heartbeat_at ?? null;
    vi.spyOn(db, 'transaction').mockImplementation(() => {
      throw new Error('lock timeout');
    });
    noteMetricSources(records([[0, 'h', 's', 'm']], a, org), a);
    await flushMetricSources({ all: true });
    expect(await beat()).toBeNull();
    vi.mocked(db.transaction).mockRestore();
    await flushMetricSources({ all: true });
    expect(await beat()).not.toBeNull();
  });

  it('backends fill a short hole themselves, the worker the long ones', async () => {
    await fillHistory();
    await db.insertInto('metric_source_holes').values([
      { hole_from: new Date(now - 20 * MIN), hole_to: new Date(now - 5 * MIN) },
      { hole_from: new Date(now - 30 * HOUR), hole_to: new Date(now - 20 * HOUR) },
    ]).execute();
    while ((await backfillMetricSources(now, { holesUpToMs: 2 * HOUR })) !== null);
    expect((await holes()).map((h) => new Date(h.hole_from).getTime())).toEqual([now - 30 * HOUR]);
    await fillHistory();
    expect(await holes()).toEqual([]);
  });

  it('points stored before the upgrade with a clock ahead are found once their time comes', async () => {
    const ahead = records([[-120, 'ahead', 'agent', 'system.uptime'], [-125, 'ahead', 'agent', 'system.uptime']], a, org);
    await reservoir.ingestMetrics(ahead);
    await fillHistory();
    const later = now + 3 * HOUR;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    const window = { organizationId: org, projectIds: [a, b], from: new Date(now + HOUR), to: new Date(later) };
    expect((await loadSourceSnapshot(window)).sources('host.name').map((h) => h.value)).toEqual(['ahead']);
    expect((await fromPoints(window)).hosts.map((h) => h.value)).toEqual(['ahead']);
  });

  it('what an older version or a crashed process left out is read from the points, then filled in', async () => {
    await fillHistory();
    await startMetricSources(now);
    // The timer of this process would write a fresh heartbeat over the one set below.
    await stopMetricSources();
    // Down to 1.8.2 for two hours: points stored, nothing written to the table.
    const gone = records([[50, 'old-version', 'agent', 'system.uptime'], [30, 'old-version', 'agent', 'system.uptime']], a, org);
    await reservoir.ingestMetrics(gone);
    await db.updateTable('metric_sources_state').set({ heartbeat_at: new Date(now - 2 * HOUR) }).execute();
    // A crash: noted, never written.
    const lost = records([[3, 'crashed', 'agent', 'system.uptime']], a, org);
    await reservoir.ingestMetrics(lost);
    noteMetricSources(lost, a);
    resetMetricSources();
    await startMetricSources(now);
    await stopMetricSources();
    for (const [what, from, to] of [['hour', 60, 0], ['past', 60, 20], ['crash', 10, 2]] as const) {
      await expectSameAnswers(scope(from, to), `before filling, ${what}`);
    }
    expect((await holes()).map((h) => new Date(h.hole_from).getTime())).toEqual([now - 2 * HOUR - 6 * MIN]);
    await fillHistory();
    expect(await holes()).toEqual([]);
    expect((await runs(a)).map((r) => r.host_name)).toEqual(expect.arrayContaining(['old-version', 'crashed']));
    for (const [what, from, to] of [['hour', 60, 0], ['past', 60, 20], ['crash', 10, 2]] as const) {
      await expectSameAnswers(scope(from, to), `filled, ${what}`);
    }
  });
});
