import { describe, it, expect, afterEach, vi } from 'vitest';
import type { SpanAlertConfig } from '@logtide/shared';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { computeSpanWindow, spanAlertWindowRange, spanMeasureValue } from '../../../modules/alerts/span-evaluator.js';
import { createTestContext, createTestProject } from '../../helpers/factories.js';
import { seedSpans, spanConfig, type SpanSeed } from './span-test-helpers.js';

const NOW = new Date('2026-12-16T10:07:30.250Z');
const IN = new Date('2026-12-16T10:03:00.000Z');
const BEFORE = new Date('2026-12-16T09:58:00.000Z');

async function setup(seeds: SpanSeed[]) {
  const ctx = await createTestContext();
  const scope = { organizationId: ctx.organization.id, projectId: ctx.project.id };
  await seedSpans(scope, seeds);
  const rule = { id: '11111111-1111-4111-8111-111111111111', organization_id: scope.organizationId, project_id: scope.projectId };
  const compute = (config: SpanAlertConfig, instances: Array<{ group_key: string; labels: Record<string, string> }> = []) =>
    computeSpanWindow(rule, config, instances, NOW);
  return { ...ctx, scope, rule, compute };
}

const instance = (service: string) => ({ group_key: JSON.stringify([service]), labels: { service } });
/** g1 to gN with i spans each. */
const ladder = (n: number): SpanSeed[] =>
  Array.from({ length: n }, (_, i) => ({ service: `g${i + 1}`, count: i + 1, at: IN }));

afterEach(() => vi.restoreAllMocks());

describe('span alert window', () => {
  it('WN01 ends one whole minute in the past', () => {
    const range = spanAlertWindowRange('5m', NOW);
    expect(range.from.toISOString()).toBe('2026-12-16T10:01:00.000Z');
    expect(range.end.toISOString()).toBe('2026-12-16T10:06:00.000Z');
    expect(range.queryTo.toISOString()).toBe('2026-12-16T10:05:59.999Z');
  });

  it('WN02 counts a boundary span in exactly one window', async () => {
    const { compute, rule } = await setup([
      { at: new Date('2026-12-16T10:00:59.999Z') },
      { at: new Date('2026-12-16T10:01:00.000Z') },
      { at: new Date('2026-12-16T10:05:59.999Z') },
      { at: new Date('2026-12-16T10:06:00.000Z') },
    ]);
    const cfg = spanConfig({ measure: 'count' });
    expect((await compute(cfg)).groups).toMatchObject([{ groupKey: '[]', values: [], labels: {}, value: 2 }]);
    const next = await computeSpanWindow(rule, cfg, [], new Date(NOW.getTime() + 5 * 60_000));
    expect(next.groups[0].value).toBe(1);
  });

  it('WN03 throughput is per minute and error rate is percent', async () => {
    const { compute } = await setup([{ at: IN, count: 9 }, { at: IN, count: 3, error: true }]);
    const throughput = await compute(spanConfig({ measure: 'throughput' }));
    expect(throughput).toMatchObject({ source: 'Throughput', unit: 'spans/min', stored: 12 });
    expect(throughput.groups[0].value).toBe(2.4);
    expect((await compute(spanConfig({ measure: 'errorRate' }))).groups[0].value).toBe(25);
  });

  it('WN04 fewer stored spans than minSpans is no value, except for traffic', async () => {
    const { compute, scope } = await setup([{ at: IN, count: 9, durationMs: 900 }]);
    expect((await compute(spanConfig())).groups).toEqual([]);
    expect((await compute(spanConfig({ measure: 'count' }))).groups[0].value).toBe(9);
    await seedSpans(scope, [{ at: IN, durationMs: 900 }]);
    expect((await compute(spanConfig())).groups).toMatchObject([{ value: 900, stored: 10 }]);
  });

  it('WN05 minSpans looks at stored spans, values at the weights', async () => {
    const { compute } = await setup([{ at: IN, count: 3, weight: 10 }]);
    expect((await compute(spanConfig())).groups).toEqual([]);
    expect(await compute(spanConfig({ measure: 'count' }))).toMatchObject({
      estimated: true,
      groups: [{ value: 30, stored: 3, estimated: true }],
    });
  });

  it('WN06 a below rule keeps the lowest groups when there are too many', async () => {
    const { compute } = await setup([...ladder(60), ...ladder(60).map((s) => ({ ...s, count: 1, at: BEFORE }))]);
    const result = await compute(spanConfig({ measure: 'count', condition: 'below', groupBy: ['service'] }));
    expect(result.groupsCapped).toBe(true);
    // Earlier groups outside the list are read by name on top of it.
    expect(result.groups.map((g) => g.value).sort((a, b) => a! - b!).slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });

  it('WN07 a known group outside the cap is read by name', async () => {
    const { compute } = await setup(ladder(60));
    const spy = vi.spyOn(reservoir, 'aggregateSpans');
    const result = await compute(spanConfig({ measure: 'count', groupBy: ['service'] }), [instance('g3')]);
    expect(result.groups.find((g) => g.labels.service === 'g3')?.value).toBe(3);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][0].onlyGroups).toEqual([['g3']]);
  });

  it('WN08 a group that stopped reads 0, an unknown one never appears', async () => {
    const { compute } = await setup([
      { service: 'web', at: BEFORE, count: 20 },
      { service: 'api', at: IN, count: 5 },
      { service: 'api', at: BEFORE, count: 5 },
      { service: 'old', at: new Date('2026-12-16T09:40:00.000Z'), count: 5 },
    ]);
    const cfg = spanConfig({ measure: 'count', condition: 'below', groupBy: ['service'] });
    const result = await compute(cfg);
    expect(Object.fromEntries(result.groups.map((g) => [g.labels.service, g.value]))).toEqual({ api: 5, web: 0 });
    // Above rules do not need it.
    const above = await compute({ ...cfg, condition: 'above' });
    expect(above.groups.map((g) => g.labels.service)).toEqual(['api']);
  });

  it('a busy group cut from the top list is not mistaken for one that stopped', async () => {
    const { compute } = await setup([...ladder(60), { service: 'g60', at: BEFORE, count: 99 }]);
    const result = await compute(spanConfig({ measure: 'count', condition: 'below', groupBy: ['service'] }));
    expect(result.groups.find((g) => g.labels.service === 'g60')?.value).toBe(60);
    expect(result.groups.every((g) => g.value! > 0)).toBe(true);
  });

  it('a group that just appeared is not judged by a below rule on traffic', async () => {
    const { compute, scope } = await setup([
      { service: 'new', at: IN, count: 3 },
      { service: 'api', at: IN, count: 3 },
      { service: 'api', at: BEFORE, count: 3 },
    ]);
    const cfg = spanConfig({ measure: 'count', condition: 'below', groupBy: ['service'] });
    const names = async (c: SpanAlertConfig, known: string[] = []) =>
      (await compute(c, known.map(instance))).groups.map((g) => g.labels.service).sort();
    expect(await names(cfg)).toEqual(['api']);
    expect(await names({ ...cfg, measure: 'throughput' })).toEqual(['api']);
    // One the rule already follows stays followed, and above rules look at every group.
    expect(await names(cfg, ['new'])).toEqual(['api', 'new']);
    expect(await names({ ...cfg, condition: 'above', threshold: 1 })).toEqual(['api', 'new']);

    // More earlier groups than one query returns: the candidate is asked for by name.
    await seedSpans(scope, Array.from({ length: 55 }, (_, i) => ({ service: `busy${i}`, at: BEFORE, count: 5 })));
    const many = (await compute(cfg)).groups.filter((g) => g.value! > 0);
    expect(many.map((g) => g.labels.service)).toEqual(['api']);
  });

  it('a 1 minute window still finds a group that stopped a few minutes ago', async () => {
    const { compute } = await setup([{ service: 'web', at: new Date('2026-12-16T10:01:30.000Z') }]);
    const result = await compute(spanConfig({ measure: 'count', condition: 'below', groupBy: ['service'], window: '1m' }));
    expect(result.groups).toMatchObject([{ labels: { service: 'web' }, value: 0 }]);
  });

  it('a known group without spans reads 0 for traffic and nothing for a percentile', async () => {
    const { compute } = await setup([]);
    const grouped = { groupBy: ['service'] };
    expect((await compute(spanConfig({ ...grouped, measure: 'count' }), [instance('web')])).groups).toMatchObject([
      { groupKey: '["web"]', value: 0, stored: 0 },
    ]);
    expect((await compute(spanConfig(grouped), [instance('web')])).groups).toEqual([]);
  });

  it('instances of an earlier group-by are neither queried nor read as 0', async () => {
    const { compute } = await setup(ladder(60));
    const stale = [
      { group_key: '[]', labels: {} },
      { group_key: '["GET /"]', labels: { operation: 'GET /' } },
      { group_key: '["a","b"]', labels: { service: 'a', operation: 'b' } },
    ];
    const result = await compute(spanConfig({ measure: 'count', groupBy: ['service'] }), stale);
    expect(result.groups).toHaveLength(50);
    expect(result.groups.every((g) => g.value! > 0)).toBe(true);
  });

  it('WN09 reads one project only', async () => {
    const { compute, organization, scope } = await setup([{ service: 'api', at: IN, count: 2 }]);
    const sibling = await createTestProject({ organizationId: organization.id });
    const other = await createTestContext();
    await seedSpans({ organizationId: organization.id, projectId: sibling.id }, [{ service: 'api', at: IN, count: 30 }]);
    await seedSpans({ organizationId: other.organization.id, projectId: other.project.id }, [{ service: 'api', at: IN, count: 40 }]);
    const cfg = spanConfig({ measure: 'count', groupBy: ['service'] });
    expect((await compute(cfg)).groups).toMatchObject([{ value: 2 }]);

    // A project of another organization, or a deleted one, gives nothing at all.
    const spy = vi.spyOn(reservoir, 'aggregateSpans');
    const foreign = { id: 'x', organization_id: other.organization.id, project_id: scope.projectId };
    expect(await computeSpanWindow(foreign, spanConfig({ measure: 'count' }), [], NOW)).toMatchObject({ groups: [], projectLive: false });
    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', scope.projectId).execute();
    expect(await compute(spanConfig({ measure: 'count' }))).toMatchObject({ groups: [], projectLive: false });
    expect(spy).not.toHaveBeenCalled();
  });

  it('WN10 a missing attribute is its own group', async () => {
    const { compute } = await setup([
      { at: IN, count: 2 },
      { at: IN, count: 3, attributes: { region: '(not set)' } },
    ]);
    const { groups } = await compute(spanConfig({ measure: 'count', groupBy: ['attr:region'] }));
    expect(groups.map((g) => [g.groupKey, g.labels['attr:region'], g.value]).sort()).toEqual([
      ['["(not set)"]', '(not set)', 3],
      ['[null]', '(not set)', 2],
    ]);
  });

  it('one oversized group value does not take the others with it', async () => {
    const { compute } = await setup([
      { at: IN, count: 2, operation: 'x'.repeat(3000) },
      { at: IN, count: 3, operation: 'ok' },
    ]);
    const result = await compute(spanConfig({ measure: 'count', groupBy: ['operation'] }));
    expect(result.groups.map((g) => g.labels.operation)).toEqual(['ok']);
    expect(result.groupsCapped).toBe(true);
  });

  it('applies every filter of the rule and ignores empty lists', async () => {
    const { compute } = await setup([
      { at: IN, service: 'api', operation: 'GET /a', durationMs: 50, attributes: { tier: 'gold' } },
      { at: IN, service: 'api', operation: 'GET /b', durationMs: 50 },
      { at: IN, service: 'web', operation: 'GET /a', durationMs: 50, error: true },
    ]);
    const count = async (filters: SpanAlertConfig['filters']) =>
      (await compute(spanConfig({ measure: 'count', filters }))).groups[0].value;
    expect(await count({ service: [], kind: [], status: [] })).toBe(3);
    expect(await count({ service: ['api'] })).toBe(2);
    expect(await count({ service: ['api', 'web'], operation: 'GET /a' })).toBe(2);
    expect(await count({ status: ['ERROR'] })).toBe(1);
    expect(await count({ attr: 'tier:gold' })).toBe(1);
    expect(await count({ minDurationMs: 60 })).toBe(0);
    expect(await count({ kind: ['CLIENT'] })).toBe(0);
  });

  it('float noise of summed weights does not cross a threshold', () => {
    const spans = { count: 9.999999999999998, errorCount: 0, stored: 9, avgMs: 1, p50Ms: 1, p95Ms: 1, p99Ms: 1 };
    expect(spanMeasureValue(spanConfig({ measure: 'count' }), spans)).toBe(10);
  });
});
