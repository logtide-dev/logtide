import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { createTestContext, createTestLog, truncateAllTables } from '../../helpers/index.js';
import { comparisonWindow } from '../../../modules/log-patterns/service.js';
import { reservoir } from '../../../database/reservoir.js';
import { db } from '../../../database/index.js';
import { buildLogFilter } from '../../../modules/query/build-log-filter.js';

const HOUR = 3_600_000;

describe('GET /api/v1/logs/patterns', () => {
  let app: FastifyInstance;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  const now = Date.now();

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await truncateAllTables();
    ctx = await createTestContext();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const seed = async (projectId: string, message: (i: number) => string, n: number, at: number, service = 'api') => {
    for (let i = 0; i < n; i++) {
      await createTestLog({ projectId, message: message(i), service, time: new Date(at + i * 1000) });
    }
  };

  const get = (params: Record<string, string> = {}, key = ctx.apiKey.plainKey, projectId = ctx.project.id) =>
    request(app.server)
      .get(`/api/v1/logs/patterns?${new URLSearchParams({ projectId, ...params }).toString()}`)
      .set('x-api-key', key);

  const lastHour = () => ({ from: new Date(now - HOUR).toISOString(), to: new Date(now).toISOString() });

  it('groups the logs of the search, with a query that finds them again', async () => {
    await seed(ctx.project.id, (i) => `user ${i} logged in from 10.0.0.${i}`, 6, now - 60_000);
    await seed(ctx.project.id, (i) => `payment ${i} rejected`, 2, now - 60_000, 'billing');

    const res = await get(lastHour());
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 8, sampled: 8, exact: true });
    expect(res.body.patterns.map((p: { template: string; count: number }) => [p.template, p.count])).toEqual([
      ['user <num> logged in from <ip>', 6],
      ['payment <num> rejected', 2],
    ]);

    for (const pattern of res.body.patterns) {
      const { filter } = buildLogFilter({ q: pattern.query });
      const found = await reservoir.query({ ...filter, projectId: ctx.project.id, from: new Date(now - HOUR), to: new Date(now), limit: 100 });
      expect(found.logs).toHaveLength(pattern.count);
    }
  });

  it('applies the search query and filters', async () => {
    await seed(ctx.project.id, (i) => `alpha ${i}`, 3, now - 60_000);
    await seed(ctx.project.id, (i) => `bravo ${i}`, 2, now - 60_000, 'billing');
    const res = await get({ ...lastHour(), q: 'service:billing' });
    expect(res.body.patterns.map((p: { template: string }) => p.template)).toEqual(['bravo <num>']);
    expect((await get({ q: '(level:error' })).status).toBe(400);
  });

  it('compares with the previous period', async () => {
    // Older data, so the previous period is covered from its start.
    await seed(ctx.project.id, (i) => `seeded ${i}`, 1, now - 3 * HOUR);
    await seed(ctx.project.id, (i) => `tick ${i}`, 25, now - 90 * 60_000);
    await seed(ctx.project.id, (i) => `boom ${i}`, 25, now - 30 * 60_000);
    const res = await get({ ...lastHour(), compare: 'previous' });
    expect(res.body.comparison).toMatchObject({ status: 'ok', total: 25 });
    const kinds = Object.fromEntries(
      res.body.patterns.map((p: { template: string; change?: { kind: string } }) => [p.template, p.change?.kind]),
    );
    expect(kinds).toEqual({ 'boom <num>': 'new', 'tick <num>': 'gone' });
  });

  it('answers an empty period and one of three logs without percentages of change', async () => {
    const empty = await get({ ...lastHour(), compare: 'previous' });
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ patterns: [], total: 0 });

    await seed(ctx.project.id, (i) => `boom ${i}`, 3, now - 60_000);
    // Another window, so the cached empty answer is not read.
    const three = await get({ from: new Date(now - 2 * HOUR).toISOString(), to: new Date(now).toISOString(), compare: 'previous' });
    expect(three.body.comparison.status).toBe('not_enough_data');
    expect(three.body.patterns[0]).toMatchObject({ count: 3 });
    expect(three.body.patterns[0].change).toBeUndefined();
  });

  it('does not compare with a period the data only covers in part', async () => {
    // Nothing before 01:30 ago: the previous hour is half empty.
    await seed(ctx.project.id, (i) => `tick ${i}`, 25, now - 90 * 60_000);
    await seed(ctx.project.id, (i) => `tick ${i + 100}`, 50, now - 30 * 60_000);
    const res = await get({ ...lastHour(), compare: 'previous' });
    expect(res.body.comparison.status).toBe('not_enough_data');
    expect(res.body.patterns[0].change).toBeUndefined();
  });

  it('does not compare with a period older than the retention', async () => {
    await db.updateTable('organizations').set({ retention_days: 1 }).where('id', '=', ctx.organization.id).execute();
    await seed(ctx.project.id, (i) => `tick ${i}`, 25, now - 49 * HOUR);
    await seed(ctx.project.id, (i) => `tick ${i + 100}`, 25, now - 30 * 60_000);
    const res = await get({
      ...lastHour(),
      compare: 'custom',
      compareFrom: new Date(now - 48 * HOUR).toISOString(),
      compareTo: new Date(now - 47 * HOUR).toISOString(),
    });
    expect(res.body.comparison.status).toBe('not_enough_data');
  });

  it('shows what a service logged before it stopped', async () => {
    await seed(ctx.project.id, (i) => `old ${i}`, 1, now - 3 * HOUR, 'other');
    await seed(ctx.project.id, (i) => `tick ${i}`, 25, now - 90 * 60_000, 'worker');
    const res = await get({ ...lastHour(), q: 'service:worker', compare: 'previous' });
    expect(res.body).toMatchObject({ total: 0, comparison: { status: 'ok', total: 25 } });
    expect(res.body.patterns).toMatchObject([{ template: 'tick <num>', count: 0, change: { kind: 'gone' } }]);
  });

  it('gives all the reads of one request the same time limit', async () => {
    await seed(ctx.project.id, (i) => `tick ${i}`, 3, now - 60_000);
    const sample = vi.spyOn(reservoir, 'sampleLogs');
    await get({ ...lastHour(), compare: 'previous' });
    const [first, second] = sample.mock.calls.map(([params]) => params.timeoutMs!);
    expect(first).toBeLessThanOrEqual(25_000);
    expect(second).toBeLessThan(first);
  });

  it('refuses a comparison that overlaps or is too wide', async () => {
    const wide = { from: new Date(now - 48 * HOUR).toISOString(), to: new Date(now).toISOString() };
    expect((await get({ ...wide, compare: 'day' })).status).toBe(400);
    expect((await get({ ...wide, compare: 'custom' })).status).toBe(400);
    expect((await get({ from: new Date(now - 40 * 24 * HOUR).toISOString() })).status).toBe(400);
  });

  it('never shows one organization the result cached for another', async () => {
    const other = await createTestContext();
    await seed(ctx.project.id, (i) => `secret of the first ${i}`, 3, now - 60_000);
    await seed(other.project.id, (i) => `the second one ${i}`, 3, now - 60_000);

    const window = lastHour();
    const mine = await get(window);
    const theirs = await get(window, other.apiKey.plainKey, other.project.id);
    expect(mine.body.patterns.map((p: { template: string }) => p.template)).toEqual(['secret of the first <num>']);
    expect(theirs.body.patterns.map((p: { template: string }) => p.template)).toEqual(['the second one <num>']);
    // And a key cannot ask for a project that is not its own.
    expect((await get(window, other.apiKey.plainKey, ctx.project.id)).status).toBe(403);
  });

  it('serves the same search from the cache for a while', async () => {
    await seed(ctx.project.id, (i) => `alpha ${i}`, 3, now - 60_000);
    const sample = vi.spyOn(reservoir, 'sampleLogs');
    const window = lastHour();
    await get(window);
    await get(window);
    expect(sample.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('has its own rate limit', async () => {
    const res = await get(lastHour());
    expect(res.headers['x-ratelimit-limit']).toBe('30');
  });
});

describe('comparisonWindow', () => {
  const from = new Date('2026-01-10T10:00:00.000Z');
  const to = new Date('2026-01-10T11:00:00.000Z');

  it('takes the window before, yesterday or last week', () => {
    expect(comparisonWindow(from, to, { compare: 'previous' })).toEqual({
      from: new Date('2026-01-10T08:59:59.999Z'),
      to: new Date('2026-01-10T09:59:59.999Z'),
    });
    expect(comparisonWindow(from, to, { compare: 'day' })!.from).toEqual(new Date('2026-01-09T10:00:00.000Z'));
    expect(comparisonWindow(from, to, { compare: 'week' })!.to).toEqual(new Date('2026-01-03T11:00:00.000Z'));
    expect(comparisonWindow(from, to, {})).toBeUndefined();
  });
});
