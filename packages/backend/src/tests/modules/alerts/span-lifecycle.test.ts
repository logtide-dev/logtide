import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('../../../queue/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../queue/connection.js')>();
  return { ...actual, createQueue: vi.fn(() => ({ add })) };
});

import type { SpanAlertConfig } from '@logtide/shared';
import { spanAlertAnalyzeQuery } from '@logtide/shared';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { evaluateSpanRule, spanAlertWindowRange } from '../../../modules/alerts/span-evaluator.js';
import type { AlertEvaluationResult } from '../../../modules/alerts/types.js';
import { getRuleRow, setRuleLifecycle } from './lifecycle-test-helpers.js';
import { clearSpans, ruleInstances, seedSpans, spanConfig, spanRule } from './span-test-helpers.js';

const T0 = new Date('2026-12-16T10:00:30.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
/** A time inside the window evaluated at `minutes`. */
const inside = (minutes: number) => at(minutes - 3);

const run = async (ruleId: string, minutes: number): Promise<AlertEvaluationResult[]> =>
  evaluateSpanRule(await getRuleRow(ruleId), at(minutes));

async function incidents(ruleId: string, organizationId: string) {
  return db
    .selectFrom('incidents')
    .selectAll()
    .where('alert_rule_id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .execute();
}

const history = (ruleId: string) =>
  db.selectFrom('alert_history').selectAll().where('rule_id', '=', ruleId).orderBy('triggered_at').execute();

beforeEach(() => {
  add.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('span rule lifecycle', () => {
  it('SE01 fires after forEvaluations breaching runs, with history, incident and span context', async () => {
    const cfg = spanConfig({ forEvaluations: 2, filters: { service: ['api'] } });
    const { rule, scope } = await spanRule(cfg);
    await seedSpans(scope, [{ at: inside(0), count: 12, durationMs: 600 }]);

    expect(await run(rule.id, 0)).toEqual([]);
    expect(await ruleInstances(rule)).toMatchObject([{ group_key: '[]', state: 'ok', consecutive_breaches: 1 }]);

    const [result, ...rest] = await run(rule.id, 1);
    expect(rest).toEqual([]);
    const range = spanAlertWindowRange('5m', at(1));
    expect(result).toMatchObject({
      kind: 'triggered',
      alert_type: 'span',
      project_id: scope.projectId,
      threshold: 500,
      time_window: 5,
      metric: {
        query_id: 'p95Ms',
        source: 'p95 duration',
        value: 600,
        unit: 'ms',
        window: '5m',
        condition: 'above',
        threshold: 500,
        labels: {},
        group_key: '[]',
        span: {
          measure: 'p95Ms',
          stored: 12,
          estimated: false,
          groups_capped: false,
          window_from: range.from.toISOString(),
          window_to: range.end.toISOString(),
          analyze_query: spanAlertAnalyzeQuery(cfg, scope.projectId, { from: range.from, to: range.end }),
        },
      },
    });
    expect((await history(rule.id)).map((h) => h.metric_metadata)).toMatchObject([{ value: 600, span: { stored: 12 } }]);
    expect((await getRuleRow(rule.id)).state).toBe('firing');
    const [incident] = await incidents(rule.id, scope.organizationId);
    expect(incident).toMatchObject({ status: 'open', severity: 'high', title: 'Slow API', project_id: scope.projectId });
    expect(incident.description).toBe('p95 duration at 600 ms (above 500 ms) over the last 5 minutes');
    expect(incident.id).toBe((result as { incident_id: string }).incident_id);
  });

  async function firing(cfg: SpanAlertConfig, o: { renotifyMinutes?: number } = {}) {
    const ctx = await spanRule(cfg, o);
    await seedSpans(ctx.scope, [{ at: inside(0), count: 12, durationMs: 600 }]);
    const fired = await run(ctx.rule.id, 0);
    expect(fired.map((r) => r.kind)).toEqual(['triggered']);
    return ctx;
  }

  it('SE02 no spans holds a firing percentile, SE04 until the no data bound', async () => {
    const { rule, scope } = await firing(spanConfig());
    expect(await run(rule.id, 10)).toEqual([]);
    expect(await ruleInstances(rule)).toMatchObject([{ state: 'firing', no_data_evaluations: 1, last_value: 600 }]);
    for (let i = 1; i < 9; i++) expect(await run(rule.id, 10 + i * 5)).toEqual([]);
    expect(await run(rule.id, 70)).toMatchObject([
      { kind: 'resolved', alert_type: 'span', metric: { reason: 'no_data', value: 600, span: { measure: 'p95Ms', stored: 0 } } },
    ]);
    expect(await incidents(rule.id, scope.organizationId)).toMatchObject([{ status: 'resolved' }]);
  });

  it('SE02b too few stored spans hold as well, they never resolve', async () => {
    const { rule, scope } = await firing(spanConfig());
    await seedSpans(scope, [{ at: inside(10), count: 9, durationMs: 10 }]);
    expect(await run(rule.id, 10)).toEqual([]);
    expect(await ruleInstances(rule)).toMatchObject([{ state: 'firing', no_data_evaluations: 1 }]);
  });

  it('SE03 resolves when the value is back', async () => {
    const { rule, scope } = await firing(spanConfig());
    await seedSpans(scope, [{ at: inside(10), count: 12, durationMs: 100 }]);
    expect(await run(rule.id, 10)).toMatchObject([
      { kind: 'resolved', metric: { reason: 'recovered', value: 100, span: { stored: 12 } } },
    ]);
    expect(await ruleInstances(rule)).toEqual([]);
    expect(await incidents(rule.id, scope.organizationId)).toMatchObject([{ status: 'resolved' }]);
  });

  it('SE05 a traffic group that disappears is 0 and resolves', async () => {
    const { rule } = await firing(spanConfig({ measure: 'count', threshold: 5, groupBy: ['service'] }));
    expect(await run(rule.id, 10)).toMatchObject([
      { kind: 'resolved', metric: { value: 0, reason: 'recovered', labels: { service: 'api' }, group_key: '["api"]' } },
    ]);
  });

  it('SE06 caps the groups and keeps following the firing ones outside the cap', async () => {
    const { rule, scope } = await spanRule(spanConfig({ measure: 'count', threshold: 50, groupBy: ['service'] }));
    const services = (minutes: number, reduced?: number) =>
      Array.from({ length: 60 }, (_, i) => ({
        service: `g${i + 1}`,
        at: inside(minutes),
        count: i + 1 === 11 && reduced !== undefined ? reduced : 101 + i,
      }));
    await seedSpans(scope, services(0));
    const fired = await run(rule.id, 0);
    expect(fired).toHaveLength(50);
    expect(fired.every((r) => r.metric?.span?.groups_capped)).toBe(true);
    const names = (await ruleInstances(rule)).map((i) => JSON.parse(i.group_key)[0]).sort();
    expect(names).toEqual(Array.from({ length: 50 }, (_, i) => `g${i + 11}`).sort());

    // Rank 60 of 60, still above the threshold: firing, with its own value.
    await clearSpans(scope.projectId);
    await seedSpans(scope, services(10, 60));
    expect(await run(rule.id, 10)).toEqual([]);
    const g11 = (await ruleInstances(rule)).find((i) => i.group_key === '["g11"]');
    expect(g11).toMatchObject({ state: 'firing', last_value: 60 });

    // Below the threshold and outside the cap: it still resolves.
    await clearSpans(scope.projectId);
    await seedSpans(scope, services(20, 20));
    expect(await run(rule.id, 20)).toMatchObject([{ kind: 'resolved', metric: { value: 20, group_key: '["g11"]' } }]);
  }, 60_000);

  it('SE07 zero traffic fires a below rule, ungrouped', async () => {
    const { rule, scope } = await spanRule(spanConfig({ measure: 'count', condition: 'below', threshold: 5 }));
    expect(await run(rule.id, 0)).toMatchObject([{ kind: 'triggered', metric: { value: 0, unit: 'spans' } }]);
    await seedSpans(scope, [{ at: inside(10), count: 8 }]);
    expect(await run(rule.id, 10)).toMatchObject([{ kind: 'resolved', metric: { value: 8 } }]);
  });

  it('SE07b zero traffic fires a below rule for the group that stopped', async () => {
    const { rule, scope } = await spanRule(
      spanConfig({ measure: 'throughput', condition: 'below', threshold: 1, groupBy: ['service'], forEvaluations: 3 })
    );
    await seedSpans(scope, [
      { service: 'web', at: inside(0), count: 30 },
      { service: 'api', at: inside(0), count: 30 },
      ...[5, 6, 7].map((m) => ({ service: 'api', at: inside(m + 1), count: 30 })),
    ]);
    expect(await run(rule.id, 0)).toEqual([]);
    expect(await run(rule.id, 5)).toEqual([]);
    expect(await run(rule.id, 6)).toEqual([]);
    expect(await run(rule.id, 7)).toMatchObject([{ kind: 'triggered', metric: { value: 0, labels: { service: 'web' } } }]);
  });

  it('a group that is gone pages once, closes with no data and stays closed until it is back', async () => {
    const { rule, scope } = await spanRule(
      spanConfig({ measure: 'count', condition: 'below', threshold: 10, groupBy: ['service'], window: '1h' })
    );
    const alive = (minutes: number) => ({ service: 'api', at: inside(minutes), count: 30 });
    await seedSpans(scope, [{ service: 'old-pod', at: inside(0), count: 30 }, ...Array.from({ length: 40 }, (_, i) => alive(i * 10))]);
    const kinds: Array<[number, string, string | undefined]> = [];
    for (let minute = 0; minute <= 240; minute++) {
      for (const r of await run(rule.id, minute)) {
        expect(r.metric?.labels).toEqual({ service: 'old-pod' });
        kinds.push([minute, r.kind, r.metric?.reason]);
      }
    }
    // The last span leaves the window after 59 minutes. A service that is down stays firing: only a day
    // without any span says that the group is gone for good.
    expect(kinds).toEqual([[59, 'triggered', undefined]]);
    expect(await run(rule.id, 59 + 24 * 60 - 1)).toEqual([]);
    expect((await getRuleRow(rule.id)).state).toBe('firing');
    expect(await run(rule.id, 59 + 24 * 60)).toMatchObject([{ kind: 'resolved', metric: { reason: 'no_data' } }]);
    expect(await ruleInstances(rule)).toEqual([]);
    expect((await getRuleRow(rule.id)).state).toBe('ok');

    // It is back, and stops again.
    await seedSpans(scope, [{ service: 'old-pod', at: inside(1501), count: 30 }]);
    expect(await run(rule.id, 1501)).toEqual([]);
    expect(await run(rule.id, 1561)).toMatchObject([{ kind: 'triggered', metric: { value: 0, labels: { service: 'old-pod' } } }]);
  }, 60_000);

  it('the ungrouped rule keeps firing while there is no traffic', async () => {
    const { rule } = await spanRule(spanConfig({ measure: 'count', condition: 'below', threshold: 5 }));
    expect(await run(rule.id, 0)).toHaveLength(1);
    for (let i = 1; i <= 15; i++) expect(await run(rule.id, i * 10)).toEqual([]);
    expect((await getRuleRow(rule.id)).state).toBe('firing');
  });

  it('says so when a breaching group found no room', async () => {
    const { rule, scope } = await spanRule(spanConfig({ measure: 'count', threshold: 5, groupBy: ['service'] }));
    const names = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ service: `g${from + i}`, at: inside(0), count: 9 }));
    await seedSpans(scope, names(0, 49));
    expect(await run(rule.id, 0)).toHaveLength(49);
    await clearSpans(scope.projectId);
    // 49 known groups without spans hold their place for this run; 2 new ones compete for the last.
    await seedSpans(scope, names(100, 2));
    const fired = (await run(rule.id, 1)).filter((r) => r.kind === 'triggered');
    expect(fired).toHaveLength(1);
    expect(fired[0].metric?.span?.groups_capped).toBe(true);
    const row = (await history(rule.id)).at(-1)!;
    expect(row.metric_metadata).toMatchObject({ span: { groups_capped: true } });
  }, 60_000);

  it('SE08 snooze mutes firing and re-notify but never the resolve; renotify follows its interval', async () => {
    const { rule, scope } = await spanRule(spanConfig(), { renotifyMinutes: 15 });
    const breach = (m: number) => seedSpans(scope, [{ at: inside(m), count: 12, durationMs: 600 }]);
    await breach(0);
    expect((await run(rule.id, 0)).map((r) => r.kind)).toEqual(['triggered']);
    await breach(10);
    expect(await run(rule.id, 10)).toEqual([]);
    await breach(15);
    expect((await run(rule.id, 15)).map((r) => r.kind)).toEqual(['renotify']);
    await setRuleLifecycle(rule.id, { snoozed_until: at(100) });
    await breach(40);
    expect(await run(rule.id, 40)).toEqual([]);
    await seedSpans(scope, [{ at: inside(50), count: 12, durationMs: 10 }]);
    expect((await run(rule.id, 50)).map((r) => r.kind)).toEqual(['resolved']);
  });

  it.each(['disable', 'delete'] as const)('SE09 %s while firing queues the resolve with the span context', async (how) => {
    const cfg = spanConfig({ measure: 'count', threshold: 5, groupBy: ['service'] });
    const { rule, scope } = await firing(cfg);
    const [fired] = await history(rule.id);
    if (how === 'disable') await alertsService.updateAlertRule(rule.id, scope.organizationId, { enabled: false });
    else await alertsService.deleteAlertRule(rule.id, scope.organizationId);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][1]).toMatchObject({
      kind: 'resolved',
      alert_type: 'span',
      metric: {
        source: 'Span count',
        unit: 'spans',
        value: 12,
        reason: 'recovered',
        group_key: '["api"]',
        labels: { service: 'api' },
        span: (fired.metric_metadata as { span: object }).span,
      },
    });
    expect(await incidents(rule.id, scope.organizationId)).toHaveLength(how === 'disable' ? 1 : 0);
  });

  it('a group-by edit holds the old groups instead of reading them as 0', async () => {
    const cfg = spanConfig({ measure: 'count', condition: 'below', threshold: 50, groupBy: ['service'] });
    const { rule, scope } = await spanRule(cfg);
    await seedSpans(scope, [-5, 0].map((m) => ({ at: inside(m), count: 12 })));
    expect(await run(rule.id, 0)).toHaveLength(1);
    await alertsService.updateAlertRule(rule.id, scope.organizationId, { spanConfig: { ...cfg, groupBy: ['operation', 'kind'] } });
    expect(await run(rule.id, 10)).toEqual([]);
    expect(await ruleInstances(rule)).toMatchObject([{ group_key: '["api"]', state: 'firing', no_data_evaluations: 1 }]);
  });

  it('of two concurrent evaluations only one applies', async () => {
    const { rule, scope } = await spanRule(spanConfig());
    await seedSpans(scope, [{ at: inside(0), count: 12, durationMs: 600 }]);
    const row = await getRuleRow(rule.id);
    const results = await Promise.all([evaluateSpanRule(row, at(0)), evaluateSpanRule(row, at(0))]);
    expect(results.flat()).toHaveLength(1);
    expect(await history(rule.id)).toHaveLength(1);
  });

  it('a failed incident phase does not lose the notification', async () => {
    const { rule, scope } = await spanRule(spanConfig());
    await seedSpans(scope, [{ at: inside(0), count: 12, durationMs: 600 }]);
    const real = db.transaction.bind(db);
    let calls = 0;
    vi.spyOn(db, 'transaction').mockImplementation(() => {
      if (++calls === 2) throw new Error('timeout exceeded when trying to connect');
      return real();
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await run(rule.id, 0)).toMatchObject([{ kind: 'triggered', incident_id: null }]);
  });
});

describe('changes during an evaluation', () => {
  const cfg = spanConfig();

  /** Runs `change` after the span query answered and before the run is applied. */
  async function evaluateDuring(change: (ctx: Awaited<ReturnType<typeof spanRule>>) => Promise<unknown>) {
    const ctx = await spanRule(cfg);
    await seedSpans(ctx.scope, [{ at: inside(0), count: 12, durationMs: 600 }]);
    const real = reservoir.aggregateSpans.bind(reservoir);
    vi.spyOn(reservoir, 'aggregateSpans').mockImplementation(async (params) => {
      const result = await real(params);
      await change(ctx);
      return result;
    });
    const results = await run(ctx.rule.id, 0);
    return { ...ctx, results };
  }

  it.each<[string, (ctx: Awaited<ReturnType<typeof spanRule>>) => Promise<unknown>]>([
    ['edited', (c) => alertsService.updateAlertRule(c.rule.id, c.scope.organizationId, { spanConfig: { ...cfg, threshold: 5000 } })],
    ['snoozed', (c) => alertsService.snoozeAlertRule(c.rule.id, c.scope.organizationId, at(500))],
    ['disabled', (c) => alertsService.updateAlertRule(c.rule.id, c.scope.organizationId, { enabled: false })],
    ['deleted', (c) => alertsService.deleteAlertRule(c.rule.id, c.scope.organizationId)],
    ['project deleted', (c) => db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', c.scope.projectId).execute()],
  ])('%s: nothing is notified or written', async (_name, change) => {
    const { rule, scope, results } = await evaluateDuring(change);
    expect(results).toEqual([]);
    expect(await ruleInstances(rule)).toEqual([]);
    expect(await history(rule.id)).toEqual([]);
    expect(await incidents(rule.id, scope.organizationId)).toEqual([]);
    expect(add).not.toHaveBeenCalled();
  });

  it('a rule whose project was already deleted holds, then closes with no data', async () => {
    const { rule, scope } = await spanRule(spanConfig({ measure: 'count', threshold: 5 }));
    await seedSpans(scope, [{ at: inside(0), count: 12 }]);
    await run(rule.id, 0);
    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', scope.projectId).execute();
    for (let i = 1; i < 10; i++) expect(await run(rule.id, i * 5)).toEqual([]);
    expect(await run(rule.id, 70)).toMatchObject([{ kind: 'resolved', metric: { reason: 'no_data' } }]);
  });
});
