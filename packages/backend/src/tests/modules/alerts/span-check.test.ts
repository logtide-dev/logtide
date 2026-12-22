import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { QueryTimeoutError } from '@logtide/reservoir';
import { db, pool } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { capabilities } from '../../../capabilities/index.js';
import { hooks, HookRejectionError } from '../../../hooks/index.js';
import { alertsService } from '../../../modules/alerts/service.js';
import {
  mayStartInPass,
  runFairly,
  SPAN_ALERT_ERROR_MESSAGE,
  SPAN_ALERT_TIMEOUT_MESSAGE,
  spanAlertConcurrency,
  timeoutPauseMinutes,
} from '../../../modules/alerts/span-pass.js';
import { databaseNotices, handOver } from '../../../modules/alerts/hand-over.js';
import type { AlertNotice } from '../../../modules/alerts/pending-notices.js';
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

describe('runFairly', () => {
  type Item = { org: string; id: number };
  const options = (limit: number, mayStart: (item: Item) => boolean = () => true) => ({
    limit,
    groupOf: (item: Item) => item.org,
    mayStart,
  });
  const items = (org: string, n: number): Item[] => Array.from({ length: n }, (_, id) => ({ org, id }));

  it('SC01 keeps the limit and the order of the results', async () => {
    let running = 0;
    let peak = 0;
    const out = await runFairly(items('a', 10), options(3), async ({ id }) => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 10 - id));
      running--;
      return id * 2;
    });
    expect(peak).toBe(3);
    expect(out).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
    expect(await runFairly([], options(3), async () => 1)).toEqual([]);
  });

  it('SC01 rejects with the first error once the running tasks settled, and starts no more', async () => {
    const done: number[] = [];
    const started: number[] = [];
    const run = runFairly(items('a', 6), options(2), async ({ id }) => {
      started.push(id);
      if (id === 0) throw new Error('first');
      await new Promise((r) => setTimeout(r, 20));
      done.push(id);
    });
    await expect(run).rejects.toThrow('first');
    expect(done).toEqual([1]);
    expect(started).toEqual([0, 1]);
  });

  it('one organization never holds every slot while another one waits', async () => {
    const running = new Map<string, number>();
    const finished: string[] = [];
    await runFairly([...items('slow', 9), ...items('b', 6)], options(3), async ({ org }) => {
      running.set(org, (running.get(org) ?? 0) + 1);
      if (finished.filter((o) => o === 'b').length < 5) expect(running.get('slow') ?? 0).toBeLessThan(3);
      await new Promise((r) => setTimeout(r, org === 'slow' ? 30 : 2));
      running.set(org, running.get(org)! - 1);
      finished.push(org);
    });
    expect(finished.slice(0, 6)).toContain('b');
    expect(finished).toHaveLength(15);
  });

  it('with one slot the organizations take turns', async () => {
    const order: string[] = [];
    await runFairly([...items('a', 4), ...items('b', 2)], options(1), async ({ org }) => void order.push(org));
    expect(order).toEqual(['a', 'b', 'a', 'b', 'a', 'a']);
  });

  it('leaves out what may not start any more', async () => {
    const order: number[] = [];
    await runFairly(items('a', 4), options(1, ({ id }) => id !== 1 && order.length < 2), async ({ id }) => void order.push(id));
    expect(order).toEqual([0, 2]);
  });

  it('the limit leaves most of the pool to everyone else', () => {
    expect(spanAlertConcurrency(3, 20)).toBe(3);
    expect(spanAlertConcurrency(16, 20)).toBe(3);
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

  it.each([
    ['one worker, passes that cross a minute', [50]],
    ['two workers', [50, 10]],
    ['two workers close to each other', [58, 1]],
  ])('every window of a rule is evaluated exactly once: %s', async (_name, seconds) => {
    const rules = [await spanRule(spanConfig(), { name: 'a' }), await spanRule(spanConfig(), { name: 'b' }), await spanRule(spanConfig(), { name: 'c' })];
    const windows = new Map<string, number[]>();
    const base = Math.floor(T0.getTime() / 60_000) * 60_000;
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    vi.spyOn(reservoir, 'aggregateSpans').mockImplementation(async ({ projectId, to }) => {
      windows.set(projectId as string, [...(windows.get(projectId as string) ?? []), (to.getTime() + 1 - base) / 60_000]);
      vi.setSystemTime(Date.now() + 8_000);
      return { groups: [], totalGroups: 0 } as never;
    });
    try {
      const starts = Array.from({ length: 8 }, (_, minute) => seconds.map((second) => minute * 60 + second)).flat().sort((a, b) => a - b);
      for (const start of starts) {
        // A pass of the other worker may still have been going.
        vi.setSystemTime(Math.max(Date.now(), base + start * 1000));
        await alertsService.checkSpanAlertRules();
      }
    } finally {
      vi.useRealTimers();
    }
    for (const { scope } of rules) {
      const seen = windows.get(scope.projectId)!;
      expect(seen).toEqual(seen.map((_, i) => seen[0] + i));
      // The first pass can reach a new rule only after the minute changed.
      expect(seen.length).toBeGreaterThanOrEqual(7);
    }
  });

  it('a window whose query failed is taken at the next pass, and a long gap brings the last three only', async () => {
    const { scope } = await spanRule(spanConfig({ forEvaluations: 3 }));
    await seedSpans(scope, [{ at: inside(0), count: 12, durationMs: 600 }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await check(0)).toEqual([]);
    const spy = vi.spyOn(reservoir, 'aggregateSpans').mockRejectedValueOnce(new Error('down'));
    expect(await check(1)).toEqual([]);
    // Minutes 1 and 2: the third breach in a row, none lost and none counted twice.
    expect((await check(2)).map((r) => r.kind)).toEqual(['triggered']);
    spy.mockClear();
    await check(60);
    expect(spy).toHaveBeenCalledTimes(3);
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

describe('fairness of the pass', () => {
  const failFor = (projectId: string, error: () => Error, calls: string[] = []) => {
    const real = reservoir.aggregateSpans.bind(reservoir);
    vi.spyOn(reservoir, 'aggregateSpans').mockImplementation(async (p) => {
      calls.push(p.projectId as string);
      if (p.projectId === projectId) throw error();
      return real(p);
    });
    return calls;
  };

  it('a failed attempt counts: rules that always fail do not come first again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const bad = await breachingRule('bad');
    for (const name of ['bad 2', 'bad 3']) await spanRule(spanConfig(), { name }, bad);
    const good = await breachingRule('good');
    const calls = failFor(bad.scope.projectId, () => new Error('boom'));
    await check(0);
    // The oldest attempt is now the one of the healthy rule.
    await db.updateTable('alert_rules').set({ last_evaluated_at: at(-1) }).where('id', '=', good.rule.id).execute();
    calls.length = 0;
    await check(1);
    expect(calls[0]).toBe(good.scope.projectId);
    expect(calls.filter((p) => p === bad.scope.projectId)).toHaveLength(3);
  });

  it('a rule that keeps timing out is tried less and less, at least every 15 minutes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rule, scope } = await breachingRule();
    const calls = failFor(scope.projectId, () => new QueryTimeoutError(30_000));
    const tried: number[] = [];
    for (let minute = 0; minute <= 46; minute++) {
      calls.length = 0;
      await check(minute);
      if (calls.length > 0) tried.push(minute);
    }
    expect(tried).toEqual([0, 1, 3, 7, 15, 30, 45]);
    expect((await getRuleRow(rule.id)).last_error).toBe(
      `${SPAN_ALERT_TIMEOUT_MESSAGE} It is checked every 15 minutes until it succeeds.`
    );
    expect([1, 2, 3, 4, 5, 6, 400].map(timeoutPauseMinutes)).toEqual([1, 2, 4, 8, 15, 15, 15]);

    // A new definition is tried at once and starts over.
    await alertsService.updateAlertRule(rule.id, scope.organizationId, { spanConfig: spanConfig({ threshold: 400 }) });
    expect(await getRuleRow(rule.id)).toMatchObject({ last_error: null, last_error_at: null, consecutive_timeouts: 0 });
    calls.length = 0;
    await check(47);
    expect(calls).toHaveLength(1);
    expect((await getRuleRow(rule.id)).last_error).toBe(SPAN_ALERT_TIMEOUT_MESSAGE);
  }, 60_000);

  it('a success ends the pause', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rule, scope } = await breachingRule();
    failFor(scope.projectId, () => new QueryTimeoutError(30_000));
    await check(0);
    await check(1);
    expect((await getRuleRow(rule.id)).consecutive_timeouts).toBe(2);
    vi.restoreAllMocks();
    await check(3);
    expect(await getRuleRow(rule.id)).toMatchObject({ consecutive_timeouts: 0, last_error: null, last_evaluated_at: at(3) });
  });

  it('a long pass stops starting rules, those that time out first', () => {
    expect(mayStartInPass({ consecutive_timeouts: 0 }, 40_000)).toBe(true);
    expect(mayStartInPass({ consecutive_timeouts: 0 }, 60_000)).toBe(false);
    expect(mayStartInPass({ consecutive_timeouts: 1 }, 10_000)).toBe(true);
    expect(mayStartInPass({ consecutive_timeouts: 1 }, 40_000)).toBe(false);
  });

  it('every rule is evaluated at the time it starts', async () => {
    await spanRule(spanConfig(), { name: 'one' });
    await spanRule(spanConfig(), { name: 'two' });
    const real = reservoir.aggregateSpans.bind(reservoir);
    vi.spyOn(reservoir, 'aggregateSpans').mockImplementation(async (p) => {
      await new Promise((r) => setTimeout(r, 30));
      return real(p);
    });
    await alertsService.checkSpanAlertRules();
    const rows = await db.selectFrom('alert_rules').select('last_evaluated_at').execute();
    const times = rows.map((r) => new Date(r.last_evaluated_at!).getTime()).sort();
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(25);
  });
});

describe('paused organization', () => {
  it('its span rules are not evaluated and keep their state', async () => {
    const paused = await breachingRule('paused');
    const active = await breachingRule('active');
    expect(await check(0)).toHaveLength(2);
    const before = await getRuleRow(paused.rule.id);
    const instances = await ruleInstances(paused.rule);
    vi.spyOn(capabilities, 'has').mockImplementation(async (org) => org !== paused.scope.organizationId);
    await check(10);
    expect(await getRuleRow(paused.rule.id)).toEqual(before);
    expect(await ruleInstances(paused.rule)).toEqual(instances);
    expect((await getRuleRow(active.rule.id)).last_evaluated_at).toEqual(at(10));
  });

  it('after it resumes, a below traffic rule waits for a full window before it is judged', async () => {
    const below = { measure: 'count', condition: 'below', threshold: 5, window: '5m', forEvaluations: 1 } as const;
    const { rule, scope } = await spanRule(spanConfig(below));
    const other = await spanRule(spanConfig({ ...below, condition: 'above', threshold: 1 }));
    await seedSpans(scope, [{ at: new Date(at(-3)), count: 20 }]);
    expect(await check(0)).toEqual([]);

    const has = vi.spyOn(capabilities, 'has').mockImplementation(async (org) => org !== scope.organizationId);
    expect(await check(10)).toEqual([]);
    has.mockRestore();

    // Ingestion refused its spans until a moment ago: an empty window says nothing.
    for (const minute of [11, 13, 16]) expect(await check(minute)).toEqual([]);
    expect((await getRuleRow(rule.id)).state).toBe('ok');
    expect((await getRuleRow(other.rule.id)).last_evaluated_at).toEqual(at(16));
    // A whole window has passed and there is still nothing: that is real.
    expect((await check(17)).map((r) => r.rule_id)).toEqual([rule.id]);
  });

  it('a failed lookup means active', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await breachingRule();
    vi.spyOn(capabilities, 'has').mockRejectedValue(new Error('no database'));
    expect(await check(0)).toHaveLength(1);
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
    const [fired] = (await check(0)) as AlertNotice[];
    const resolved = { ...fired, kind: 'resolved' } as AlertNotice;
    if (how === 'disabled') await alertsService.updateAlertRule(rule.id, scope.organizationId, { enabled: false });
    else if (how === 'deleted') await alertsService.deleteAlertRule(rule.id, scope.organizationId);
    else await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', scope.projectId).execute();

    const sent: AlertEvaluationResult[] = [];
    await handOver(databaseNotices, row, [fired, resolved], deliverTo(sent));
    expect(sent).toEqual([resolved]);
  });

  it('delivers everything once for a live rule, and keeps it when the lock cannot be taken', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rule } = await breachingRule();
    const results = (await check(0)) as AlertNotice[];
    const row = await getRuleRow(rule.id);
    const sent: AlertEvaluationResult[] = [];
    const broken = vi.spyOn(db, 'transaction').mockImplementation(() => {
      throw new Error('timeout exceeded when trying to connect');
    });
    await expect(handOver(databaseNotices, row, results, deliverTo(sent))).rejects.toThrow('timeout');
    expect(sent).toEqual([]);
    broken.mockRestore();
    await handOver(databaseNotices, row, results, deliverTo(sent));
    await handOver(databaseNotices, row, results, deliverTo(sent));
    expect(sent).toEqual(results);
  });
});

describe('a queue that does not answer', () => {
  it('holds the rule and the project for a bounded time only', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { rule, scope } = await breachingRule();
    const results = (await check(0)) as AlertNotice[];
    const deliver = vi.fn(() => new Promise<void>(() => {}));
    expect(await handOver(databaseNotices, await getRuleRow(rule.id), results, deliver, 50)).toBe('late');
    // Handed over once: the queue client still holds the jobs and sends them when it is back.
    expect(deliver).toHaveBeenCalledTimes(1);
    await db.updateTable('projects').set({ name: 'renamed' }).where('id', '=', scope.projectId).execute();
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
