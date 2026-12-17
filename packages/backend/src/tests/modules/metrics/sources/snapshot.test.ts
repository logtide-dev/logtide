import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetricRecord } from '@logtide/reservoir';
import { db } from '../../../../database/index.js';
import { reservoir } from '../../../../database/reservoir.js';
import { createTestContext, createTestProject } from '../../../helpers/index.js';
import { metricsService } from '../../../../modules/metrics/service.js';
import { retentionService } from '../../../../modules/retention/index.js';
import { backfillMetricSources } from '../../../../modules/metrics/sources/backfill.js';
import {
  flushMetricSources,
  noteMetricSources,
  resetMetricSources,
  RUN_GAP_MS,
  SOURCE_WRITE_MS,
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
    await db.deleteFrom('metric_sources_state').execute();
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
    for (let i = 0; i < 3; i++) await backfillMetricSources(now);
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
    expect(new Date((await state())!.covered_from!).getTime()).toBe(now - HOUR);
  });

  it('a slice that fails is tried again, smaller', async () => {
    const read = vi.spyOn(reservoir, 'getMetricSourceSeries').mockRejectedValueOnce(new Error('statement timeout'));
    await expect(backfillMetricSources(now)).rejects.toThrow('statement timeout');
    expect((await state())!.covered_from).toBeNull();
    expect((await state())!.lease_until).toBeNull();
    await backfillMetricSources(now);
    expect(read.mock.calls[1][0].from.getTime()).toBe(now - HOUR / 2);
    expect(new Date((await state())!.covered_from!).getTime()).toBe(now - HOUR / 2);
    read.mockRestore();
    await fillHistory();
    await expectSameAnswers(scope(700, 0), 'after a failure');
  });
});
