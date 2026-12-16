import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { QueryTimeoutError } from '@logtide/reservoir';
import { db, pool } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { hooks, HookRejectionError } from '../../../hooks/index.js';
import { alertsService } from '../../../modules/alerts/service.js';
import {
  deliverSpanResults,
  mapWithConcurrency,
  SPAN_ALERT_ERROR_MESSAGE,
  SPAN_ALERT_TIMEOUT_MESSAGE,
  spanAlertConcurrency,
} from '../../../modules/alerts/span-pass.js';
import type { AlertEvaluationResult } from '../../../modules/alerts/types.js';
import { singleFlight } from '../../../queue/jobs/alert-pass.js';
import { createTestAlertRule, createTestContext, createTestProject } from '../../helpers/factories.js';
import { getRuleRow } from './lifecycle-test-helpers.js';
import { ruleInstances, seedSpans, spanConfig, spanRule } from './span-test-helpers.js';

const T0 = new Date('2026-12-16T10:00:30.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const inside = (minutes: number) => at(minutes - 3);
const check = (minutes: number) => alertsService.checkSpanAlertRules({ now: at(minutes) });

async function breachingRule(name = 'Slow API') {
  const ctx = await spanRule(spanConfig(), { name });
  await seedSpans(ctx.scope, [{ at: inside(0), count: 12, durationMs: 600 }]);
  return ctx;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mapWithConcurrency', () => {
  it('SC01 keeps the limit and the order', async () => {
    let running = 0;
    let peak = 0;
    const out = await mapWithConcurrency(Array.from({ length: 10 }, (_, i) => i), 3, async (i) => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 10 - i));
      running--;
      return i * 2;
    });
    expect(peak).toBe(3);
    expect(out).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
    expect(await mapWithConcurrency([], 3, async () => 1)).toEqual([]);
  });

  it('SC01 rejects with the first error once the running tasks settled, and starts no more', async () => {
    const done: number[] = [];
    const started: number[] = [];
    const run = mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (i) => {
      started.push(i);
      if (i === 0) throw new Error('first');
      await new Promise((r) => setTimeout(r, 20));
      done.push(i);
    });
    await expect(run).rejects.toThrow('first');
    expect(done).toEqual([1]);
    expect(started).toEqual([0, 1]);
  });

  it('the limit leaves most of the pool to everyone else', () => {
    expect(spanAlertConcurrency(3, 20)).toBe(3);
    expect(spanAlertConcurrency(16, 20)).toBe(5);
    expect(spanAlertConcurrency(3, 5)).toBe(1);
    expect(spanAlertConcurrency(3, 1)).toBe(1);
  });
});

describe('span alert pass', () => {
  it('SC02 a timeout is recorded on the rule and changes nothing else', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rule, scope } = await breachingRule();
    expect(await check(0)).toHaveLength(1);
    const instances = await ruleInstances(rule);
    const before = await getRuleRow(rule.id);

    const spy = vi.spyOn(reservoir, 'aggregateSpans').mockRejectedValue(new QueryTimeoutError(30_000));
    expect(await check(10)).toEqual([]);
    const failed = await getRuleRow(rule.id);
    expect(failed).toMatchObject({ last_error: SPAN_ALERT_TIMEOUT_MESSAGE, state: 'firing' });
    expect(failed.last_error_at).toEqual(at(10));
    expect(failed.last_evaluated_at).toEqual(before.last_evaluated_at);
    expect(failed.updated_at).toEqual(before.updated_at);
    expect(await ruleInstances(rule)).toEqual(instances);

    // Every member reads this field: the engine's own text can carry SQL or a host name.
    spy.mockRejectedValue(new Error('connect ECONNREFUSED db.internal:5432'));
    await check(11);
    expect((await getRuleRow(rule.id)).last_error).toBe(SPAN_ALERT_ERROR_MESSAGE);

    spy.mockRestore();
    await seedSpans(scope, [{ at: inside(12), count: 12, durationMs: 600 }]);
    expect(await check(12)).toEqual([]);
    expect(await getRuleRow(rule.id)).toMatchObject({ last_error: null, last_error_at: null, last_evaluated_at: at(12) });
  });

  it('an error of a rule edited meanwhile is not recorded on the new definition', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rule, scope } = await breachingRule();
    vi.spyOn(reservoir, 'aggregateSpans').mockImplementation(async () => {
      await alertsService.updateAlertRule(rule.id, scope.organizationId, { spanConfig: spanConfig({ threshold: 1 }) });
      throw new QueryTimeoutError(30_000);
    });
    expect(await check(0)).toEqual([]);
    expect((await getRuleRow(rule.id)).last_error).toBeNull();
  });

  it('SC03 each pass evaluates its own rules only', async () => {
    const { rule, organization, project } = await breachingRule();
    const log = await createTestAlertRule({ organizationId: organization.id, projectId: project.id });
    await alertsService.checkAlertRules({ now: at(0) });
    expect((await getRuleRow(rule.id)).last_evaluated_at).toBeNull();
    expect((await getRuleRow(log.id)).last_evaluated_at).toEqual(at(0));
    expect((await check(1)).map((r) => r.rule_id)).toEqual([rule.id]);
    expect((await getRuleRow(log.id)).last_evaluated_at).toEqual(at(0));
  });

  it('SC04 a failing rule does not stop the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = await breachingRule('bad');
    const good = await breachingRule('good');
    const real = reservoir.aggregateSpans.bind(reservoir);
    vi.spyOn(reservoir, 'aggregateSpans').mockImplementation(async (p) => {
      if (p.projectId === bad.scope.projectId) throw new Error('boom');
      return real(p);
    });
    expect((await check(0)).map((r) => r.rule_id)).toEqual([good.rule.id]);
    expect((await getRuleRow(bad.rule.id)).last_error).toBe(SPAN_ALERT_ERROR_MESSAGE);
  });

  it('a RangeError is our own advice and reaches the author of the rule', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rule } = await breachingRule();
    vi.spyOn(reservoir, 'aggregateSpans').mockRejectedValue(new RangeError('Too many groups. Narrow the range.'));
    await check(0);
    expect((await getRuleRow(rule.id)).last_error).toBe('Too many groups. Narrow the range.');
  });

  it('SC06 two projects of one organization never mix', async () => {
    const a = await spanRule(spanConfig({ measure: 'count', threshold: 5, groupBy: ['service'] }));
    const b = await createTestProject({ organizationId: a.organization.id });
    await seedSpans({ organizationId: a.organization.id, projectId: b.id }, [{ at: inside(0), count: 12 }]);
    const spy = vi.spyOn(reservoir, 'aggregateSpans');
    expect(await check(0)).toEqual([]);
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    for (const [params] of spy.mock.calls) {
      expect(params.projectId).toBe(a.scope.projectId);
      expect(params).not.toHaveProperty('organizationId');
    }
  });

  it('a second pass in the same minute does not count a breach twice', async () => {
    const { rule, scope } = await spanRule(spanConfig({ forEvaluations: 2 }));
    await seedSpans(scope, [{ at: inside(0), count: 12, durationMs: 600 }]);
    await check(0);
    await alertsService.checkSpanAlertRules({ now: new Date(at(0).getTime() + 20_000) });
    expect(await ruleInstances(rule)).toMatchObject([{ state: 'ok', consecutive_breaches: 1 }]);
    expect(await check(1)).toHaveLength(1);
  });

  it('only one pass runs at a time across workers, and the lock is released', async () => {
    await breachingRule();
    const client = await pool.connect();
    const spy = vi.spyOn(reservoir, 'aggregateSpans');
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('span-alert-pass'))");
      expect(await check(0)).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await check(0)).toHaveLength(1);
    expect(pool.waitingCount).toBe(0);
    expect(pool.totalCount - pool.idleCount).toBe(0);
  });

  it('a rejecting hook skips the rule without marking it', async () => {
    const { rule } = await breachingRule();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(hooks, 'hasHandlers').mockImplementation((name) => name === 'beforeAlertEvaluation');
    const run = vi.spyOn(hooks, 'run').mockRejectedValue(new HookRejectionError('x', 'no'));
    expect(await check(0)).toEqual([]);
    expect(run).toHaveBeenCalledWith('beforeAlertEvaluation', expect.objectContaining({ ruleId: rule.id, ruleType: 'span' }));
    expect(await getRuleRow(rule.id)).toMatchObject({ last_evaluated_at: null, last_error: null });
  });
});

describe('delivery', () => {
  const deliverTo = (sent: AlertEvaluationResult[]) => async (results: AlertEvaluationResult[]) => {
    sent.push(...results);
  };

  it('hands over the results of each rule as soon as it was evaluated', async () => {
    await breachingRule('one');
    await breachingRule('two');
    const order: string[] = [];
    const real = reservoir.aggregateSpans.bind(reservoir);
    vi.spyOn(reservoir, 'aggregateSpans').mockImplementation(async (p) => {
      order.push('query');
      return real(p);
    });
    await alertsService.checkSpanAlertRules({ now: at(0), deliver: async () => void order.push('deliver') });
    // Test pool: one rule at a time.
    expect(order).toEqual(['query', 'deliver', 'query', 'deliver']);
  });

  // A resolve queued by the disable or delete must never be followed by the trigger.
  it.each(['disabled', 'deleted', 'project deleted'])('%s after the run was applied: only resolves go out', async (how) => {
    const { rule, scope } = await breachingRule();
    const row = await getRuleRow(rule.id);
    const [fired] = await check(0);
    const resolved = { ...fired, kind: 'resolved' } as AlertEvaluationResult;
    if (how === 'disabled') await alertsService.updateAlertRule(rule.id, scope.organizationId, { enabled: false });
    else if (how === 'deleted') await alertsService.deleteAlertRule(rule.id, scope.organizationId);
    else await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', scope.projectId).execute();

    const sent: AlertEvaluationResult[] = [];
    await deliverSpanResults(row, [fired, resolved], deliverTo(sent));
    expect(sent).toEqual([resolved]);
  });

  it('delivers everything once for a live rule, and also when the lock cannot be taken', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rule } = await breachingRule();
    const results = await check(0);
    const row = await getRuleRow(rule.id);
    const sent: AlertEvaluationResult[] = [];
    await deliverSpanResults(row, results, deliverTo(sent));
    expect(sent).toEqual(results);
    vi.spyOn(db, 'transaction').mockImplementation(() => {
      throw new Error('timeout exceeded when trying to connect');
    });
    sent.length = 0;
    await deliverSpanResults(row, results, deliverTo(sent));
    expect(sent).toEqual(results);
  });
});

describe('worker timer', () => {
  it('SC05 skips an overlapping run and frees the lock after a failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let finish: () => void = () => {};
    const fn = vi.fn(() => new Promise<void>((r) => (finish = r)));
    const pass = singleFlight('Span alert check', fn);
    const first = pass();
    await pass();
    expect(fn).toHaveBeenCalledTimes(1);
    finish();
    await first;
    fn.mockRejectedValueOnce(new Error('x'));
    await expect(pass()).rejects.toThrow('x');
    const third = pass();
    expect(fn).toHaveBeenCalledTimes(3);
    finish();
    await third;
  });

  it('SC05 the worker runs span rules on a timer of their own', () => {
    // worker.ts starts every worker on import, so its wiring is read as text.
    const worker = readFileSync(new URL('../../../worker.ts', import.meta.url), 'utf8');
    expect(worker).toMatch(/const checkSpanAlerts = singleFlight\(/);
    expect(worker).toMatch(/setInterval\(checkSpanAlerts, 60000\)/);
    const logPass = worker.slice(worker.indexOf('const checkAlerts ='), worker.indexOf('const checkSpanAlerts ='));
    expect(logPass).toContain('checkAlertRules');
    expect(logPass).not.toContain('checkSpanAlertRules');
  });
});
