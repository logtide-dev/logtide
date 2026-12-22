import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { QueryTimeoutError, RegexNotSupportedError } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import type { AlertEvaluationResult } from '../../../modules/alerts/types.js';
import { alertNotificationJobKey } from '../../../queue/jobs/alert-evaluation.js';
import { createTestAlertRule, createTestContext, createTestLog } from '../../helpers/factories.js';
import { getRuleRow, setRuleLifecycle } from './lifecycle-test-helpers.js';

const T0 = new Date('2026-12-20T10:00:30.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const run = (minutes: number): Promise<AlertEvaluationResult[]> => alertsService.checkAlertRules({ now: at(minutes) });
const kinds = (results: AlertEvaluationResult[]) => results.map((r) => r.kind as string);

type Rule = Awaited<ReturnType<typeof createTestAlertRule>>;

async function logRule(o: Parameters<typeof createTestAlertRule>[0] = {}) {
  const ctx = await createTestContext();
  const rule = await createTestAlertRule({
    organizationId: ctx.organization.id,
    projectId: ctx.project.id,
    name: 'Error burst',
    threshold: 1,
    timeWindow: 5,
    level: ['error'],
    ...o,
  });
  return { ...ctx, rule };
}

const anotherRule = (rule: Rule, name: string) =>
  createTestAlertRule({
    organizationId: rule.organization_id,
    projectId: rule.project_id,
    name,
    threshold: 1,
    timeWindow: 5,
    level: ['error'],
  });

const timeout = () => new QueryTimeoutError(30_000);

/** Runs every minute from `from` to `to` and returns everything that came out. */
async function everyMinute(from: number, to: number): Promise<Array<{ minute: number; result: AlertEvaluationResult }>> {
  const out: Array<{ minute: number; result: AlertEvaluationResult }> = [];
  for (let minute = from; minute <= to; minute++) {
    for (const result of await run(minute)) out.push({ minute, result });
  }
  return out;
}

let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(incidentsService, 'openOrUpdateFromSource').mockResolvedValue({ incident: { id: null } as never, created: true });
  vi.spyOn(incidentsService, 'resolveFromSource').mockResolvedValue(null as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a log rule whose query fails', () => {
  it('shows the timeout on the rule, keeps its state and clears it on success', async () => {
    const { rule } = await logRule();
    await setRuleLifecycle(rule.id, { state: 'firing', last_triggered_at: at(-10), last_notified_at: at(-10), renotify_minutes: 5 });
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(timeout());

    expect(await run(0)).toEqual([]);
    const failed = await getRuleRow(rule.id);
    // Not resolved, not told again as if it had been checked.
    expect(failed).toMatchObject({ state: 'firing', last_evaluated_at: null, last_notified_at: at(-10), consecutive_timeouts: 1 });
    expect(failed.last_error).toContain('took too long');
    expect(failed.last_error_at).toEqual(at(0));

    count.mockResolvedValue({ count: 4 });
    expect(kinds(await run(1))).toEqual(['renotify']);
    expect(await getRuleRow(rule.id)).toMatchObject({
      state: 'firing',
      last_error: null,
      last_error_at: null,
      consecutive_timeouts: 0,
      last_evaluated_at: at(1),
    });
    expect(logged).toHaveBeenCalled();
  });

  it('waits longer after a timeout, never more than two minutes', async () => {
    const { rule } = await logRule();
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(timeout());
    const attempts: number[] = [];
    for (let minute = 0; minute <= 10; minute++) {
      const before = count.mock.calls.length;
      await run(minute);
      if (count.mock.calls.length > before) attempts.push(minute);
    }
    expect(attempts).toEqual([0, 1, 3, 5, 7, 9]);
    expect((await getRuleRow(rule.id)).last_error).toContain('checked every 2 minutes');
  });

  it('says why the engine refused a regex, and never copies another error of the engine', async () => {
    const { rule } = await logRule();
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(new RegexNotSupportedError('This regex is too expensive.'));
    await run(0);
    expect((await getRuleRow(rule.id)).last_error).toBe('This regex is too expensive.');
    count.mockRejectedValue(new Error('connect ECONNREFUSED db.internal:5432'));
    await run(1);
    expect((await getRuleRow(rule.id)).last_error).toBe('The query failed. The details are in the server log.');
  });

  it('shows a stored query that no longer parses', async () => {
    const { rule } = await logRule();
    await setRuleLifecycle(rule.id, { query: '(broken' });
    await run(0);
    expect((await getRuleRow(rule.id)).last_error).toContain('position');
  });

  it('a baseline that cannot be read is a failure too: a firing anomaly does not resolve', async () => {
    const { rule } = await logRule();
    await db
      .updateTable('alert_rules')
      .set({
        alert_type: 'rate_of_change',
        baseline_type: 'rolling_7d_avg',
        deviation_multiplier: 2,
        metadata_filters: JSON.stringify([{ key: 'env', op: 'equals', value: 'prod' }]) as never,
        state: 'firing',
        last_triggered_at: at(-10),
        last_notified_at: at(-10),
      })
      .where('id', '=', rule.id)
      .where('organization_id', '=', rule.organization_id)
      .execute();
    vi.spyOn(reservoir, 'count').mockRejectedValue(timeout());
    expect(await run(0)).toEqual([]);
    expect(await getRuleRow(rule.id)).toMatchObject({ state: 'firing', last_evaluated_at: null, consecutive_timeouts: 1 });
  });

  it('a rule with a window of one minute is tried every minute: it would miss logs', async () => {
    await logRule({ timeWindow: 1 });
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(timeout());
    await everyMinute(0, 5);
    expect(count).toHaveBeenCalledTimes(6);
  });

  it('sees a burst that comes right after an outage', async () => {
    await logRule();
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ from, to }) => {
      // Storage is back at minute 16, logs arrive from 17 to 20.
      if (to < at(16)) throw timeout();
      return { count: to >= at(17) && from <= at(20) ? 50 : 0 };
    });
    const fired = (await everyMinute(0, 30)).filter(({ result }) => result.kind === 'triggered');
    expect(fired).toHaveLength(1);
    expect(fired[0].minute).toBeLessThanOrEqual(19);
  });

  it('a corrected query is tried at the next minute, without the pause of the old one', async () => {
    const { rule, organization } = await logRule();
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(timeout());
    await everyMinute(0, 7);
    count.mockClear();
    await alertsService.updateAlertRule(rule.id, organization.id, { query: 'fixed' });
    expect(await getRuleRow(rule.id)).toMatchObject({ last_error: null, last_error_at: null, consecutive_timeouts: 0 });
    count.mockResolvedValue({ count: 0 });
    await run(8);
    expect(count).toHaveBeenCalledTimes(1);
  });
});

describe('a hole in the checks of a log rule', () => {
  it('is left on the rule when it is longer than the window', async () => {
    const { rule, organization } = await logRule({ timeWindow: 5 });
    vi.spyOn(reservoir, 'count').mockResolvedValue({ count: 0 });
    const gap = async () => (await alertsService.getAlertRule(rule.id, organization.id))!.lastGap;
    await run(0);
    await run(5);
    expect(await gap()).toBeNull();
    await run(60);
    // The check of minute 60 read the logs from minute 55 on.
    expect(await gap()).toEqual({ from: at(5).toISOString(), to: at(55).toISOString() });
  });
});

describe('telling people about a failing rule', () => {
  it('once after 15 minutes, once when it works again', async () => {
    const { rule } = await logRule();
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(new Error('down'));
    const failing = await everyMinute(0, 60);
    expect(failing.map(({ minute, result }) => [minute, result.kind])).toEqual([[15, 'checks_failing']]);
    expect(failing[0].result).toMatchObject({
      organization_id: rule.organization_id,
      rules: [expect.objectContaining({ id: rule.id, name: 'Error burst', since: at(0).toISOString(), firing: false })],
    });

    count.mockResolvedValue({ count: 0 });
    const back = await everyMinute(61, 90);
    // Not at the first check that works: it has to last five minutes.
    expect(back.map(({ minute, result }) => [minute, result.kind])).toEqual([[66, 'checks_recovered']]);
  });

  it('says nothing about a short failure', async () => {
    await logRule();
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(new Error('down'));
    expect(await everyMinute(0, 10)).toEqual([]);
    count.mockResolvedValue({ count: 0 });
    expect(await everyMinute(11, 40)).toEqual([]);
  });

  it('puts the rules of an outage in one message', async () => {
    const { rule } = await logRule();
    const others = await Promise.all(['b', 'c', 'd'].map((name) => anotherRule(rule, name)));
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(new Error('down'));
    const failing = await everyMinute(0, 20);
    expect(failing).toHaveLength(1);
    const { rules } = failing[0].result as unknown as { rules: Array<{ id: string }> };
    expect(rules.map((r) => r.id).sort()).toEqual([rule.id, ...others.map((r) => r.id)].sort());

    count.mockResolvedValue({ count: 0 });
    expect((await everyMinute(21, 60)).map(({ result }) => result.kind)).toEqual(['checks_recovered']);
  });

  it('a rule that fails on and off is not a message each time', async () => {
    await logRule();
    const count = vi.spyOn(reservoir, 'count');
    const messages: Array<[number, string]> = [];
    for (let cycle = 0; cycle < 12; cycle++) {
      count.mockRejectedValue(new Error('down'));
      for (const m of await everyMinute(cycle * 30, cycle * 30 + 19)) messages.push([m.minute, m.result.kind]);
      count.mockResolvedValue({ count: 0 });
      for (const m of await everyMinute(cycle * 30 + 20, cycle * 30 + 29)) messages.push([m.minute, m.result.kind]);
    }
    // After the second failure of the day ten quiet minutes no longer count as working.
    expect(messages).toEqual([[15, 'checks_failing'], [25, 'checks_recovered'], [75, 'checks_failing']]);
  });

  it('a rule that fails 14 minutes out of 15 is told, once', async () => {
    await logRule();
    let minute = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async () => {
      if (minute % 15 === 14) return { count: 0 };
      throw new Error('down');
    });
    const messages: Array<[number, string]> = [];
    for (; minute < 240; minute++) for (const r of await run(minute)) messages.push([minute, r.kind]);
    expect(messages).toEqual([[16, 'checks_failing']]);
  });

  it('a rule that fails again after "works again" is told again within the hour', async () => {
    await logRule();
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(new Error('down'));
    const messages = await everyMinute(0, 19);
    count.mockResolvedValue({ count: 0 });
    messages.push(...(await everyMinute(20, 26)));
    count.mockRejectedValue(new Error('down'));
    messages.push(...(await everyMinute(27, 180)));
    expect(messages.map(({ minute, result }) => [minute, result.kind])).toEqual([
      [15, 'checks_failing'], [25, 'checks_recovered'], [75, 'checks_failing'],
    ]);
  });

  it('one rule works again, another only seems to: the incident stays open until both do', async () => {
    const { rule } = await logRule({ name: 'A' });
    const flapping = await createTestAlertRule({
      organizationId: rule.organization_id, projectId: rule.project_id, name: 'X', threshold: 1, timeWindow: 5, level: ['error'], service: 'flap',
    });
    let minute = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ service }) => {
      const flap = JSON.stringify(service ?? '').includes('flap');
      if (flap ? minute === 24 || minute === 25 || minute >= 200 : minute >= 20) return { count: 0 };
      throw new Error('down');
    });
    const messages: Array<[string, string[], number]> = [];
    for (; minute < 240; minute++) {
      for (const r of await run(minute)) if ('rules' in r) messages.push([r.kind, r.rules.map((q) => q.name), r.still_failing]);
    }
    expect(messages).toEqual([
      ['checks_failing', ['A', 'X'], 2],
      ['checks_recovered', ['A'], 1],
      ['checks_recovered', ['X'], 0],
    ]);
    expect((await getRuleRow(flapping.id)).last_error).toBeNull();
  });

  it('a message the queue refuses is offered again until it is taken, always the same one', async () => {
    await logRule();
    vi.spyOn(reservoir, 'count').mockRejectedValue(new Error('down'));
    const offered: Array<{ minute: number; key: string }> = [];
    for (let minute = 0; minute <= 90; minute++) {
      await alertsService.checkAlertRules({
        now: at(minute),
        deliver: async ([result]) => {
          offered.push({ minute, key: alertNotificationJobKey(result) });
          if (minute < 20) throw new Error('queue down');
        },
      });
    }
    expect(offered.map((o) => o.minute)).toEqual([15, 16, 17, 18, 19, 20]);
    expect(new Set(offered.map((o) => o.key)).size).toBe(1);
  });

  it('never mixes the rules of two organizations', async () => {
    const a = await logRule({ name: 'rule of a' });
    const b = await logRule({ name: 'rule of b' });
    vi.spyOn(reservoir, 'count').mockRejectedValue(new Error('down'));
    const told = (await everyMinute(0, 16)).map(({ result }) => result as unknown as { organization_id: string; rules: Array<{ id: string }> });
    expect(told).toHaveLength(2);
    for (const { organization, rule } of [a, b]) {
      expect(told.find((t) => t.organization_id === organization.id)!.rules.map((r) => r.id)).toEqual([rule.id]);
    }
  });
});

describe('a slow rule and the other rules', () => {
  /** Rules that timed out ten minutes ago. */
  const timedOutBefore = (rules: Rule[]) =>
    Promise.all(
      rules.map((r) =>
        db
          .updateTable('alert_rules')
          .set({ consecutive_timeouts: 1, last_error: 'x', last_error_at: at(-10) })
          .where('id', '=', r.id)
          .where('organization_id', '=', r.organization_id)
          .execute()
      )
    );

  it('a rule that timed out once is tried again however long the other rules of its organization take', async () => {
    const { rule } = await logRule({ name: 'unlucky' });
    for (const n of [1, 2, 3]) {
      await createTestAlertRule({
        organizationId: rule.organization_id, projectId: rule.project_id, name: `fast ${n}`, threshold: 1, timeWindow: 5, level: ['error'], service: 'fast',
      });
    }
    vi.useFakeTimers({ toFake: ['Date'], now: at(0) });
    let unlucky = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async (params) => {
      if (JSON.stringify(params).includes('fast')) {
        vi.setSystemTime(Date.now() + 9_000);
        return { count: 0 };
      }
      if (++unlucky === 1) throw timeout();
      return { count: 5 };
    });
    try {
      expect((await everyMinute(0, 5)).map(({ minute, result }) => [minute, result.kind])).toEqual([[1, 'triggered']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('healthy rules are checked every minute while the slow ones wait for their turn', async () => {
    const other = await logRule({ name: 'slow' });
    const mine = await logRule({ name: 'mine slow' });
    await createTestAlertRule({
      organizationId: mine.organization.id, projectId: mine.project.id, name: 'healthy', threshold: 1, timeWindow: 5, level: ['error'], service: 'healthy',
    });
    await timedOutBefore([other.rule, mine.rule]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const healthy: number[] = [];
    let slow = 0;
    let running = 0;
    let peak = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ to, service }) => {
      if (JSON.stringify(service ?? '').includes('healthy')) {
        healthy.push(Math.round((to.getTime() - T0.getTime()) / 60_000));
        return { count: 0 };
      }
      slow++;
      peak = Math.max(peak, ++running);
      await gate;
      running--;
      return { count: 0 };
    });
    const passes: Array<Promise<unknown>> = [];
    for (let minute = 0; minute < 5; minute++) {
      passes.push(run(minute));
      await vi.waitFor(() => expect(healthy).toHaveLength(minute + 1), { timeout: 4000 });
    }
    expect(healthy).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(1);
    release();
    await Promise.all(passes);
    // Both got their turn, once each.
    expect(slow).toBe(2);
  });

  it('an older pass that ends late does not let a rule run twice at a time', async () => {
    const a = await logRule({ name: 'a' });
    const b = await logRule({ name: 'b' });
    const gates = new Map([a, b].map((x) => {
      let open!: () => void;
      const wait = new Promise<void>((resolve) => (open = resolve));
      return [x.project.id, { open, wait }];
    }));
    let calls = 0;
    let running = 0;
    let peak = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ projectId }) => {
      if (projectId === b.project.id) await gates.get(b.project.id)!.wait;
      else {
        peak = Math.max(peak, ++running);
        if (++calls > 1) await gates.get(a.project.id)!.wait;
        running--;
      }
      return { count: 0 };
    });
    const first = run(0);
    await vi.waitFor(async () => expect((await getRuleRow(a.rule.id)).last_evaluated_at).toEqual(at(0)), { timeout: 4000 });
    const second = run(1);
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 4000 });
    gates.get(b.project.id)!.open();
    await first;
    await run(2);
    expect(calls).toBe(2);
    expect(peak).toBe(1);
    gates.get(a.project.id)!.open();
    await second;
  });

  it('when the storage is back after an outage the pauses end', async () => {
    const { rule } = await logRule({ name: 'a' });
    const rules = [rule, ...(await Promise.all(['b', 'c', 'd'].map((name) => anotherRule(rule, name))))];
    let calls = 0;
    // The storage comes back between the third and the fourth rule of minute 3.
    vi.spyOn(reservoir, 'count').mockImplementation(async () => {
      if (++calls <= 11) throw timeout();
      return { count: 0 };
    });
    await everyMinute(0, 3);
    // The three that failed just before are tried again at once.
    expect(calls).toBe(15);
    // Alone, a rule that timed out for the third time would wait until minute 5.
    for (const r of rules) expect((await getRuleRow(r.id)).last_error).toBeNull();
  });
});

describe('a slow rule and the other organizations', () => {
  it('delays only its own organization, also at the next pass', async () => {
    const slow = await logRule({ name: 'slow' });
    const fine = await logRule({ name: 'fine' });
    await createTestLog({ projectId: fine.project.id, level: 'error', message: 'boom', time: at(-1) });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const real = reservoir.count.bind(reservoir);
    let slowRuns = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async (params) => {
      if (params.projectId !== slow.project.id) return real(params);
      slowRuns++;
      await gate;
      return { count: 1 };
    });

    const delivered: string[] = [];
    const pass = (minute: number) =>
      alertsService.checkAlertRules({
        now: at(minute),
        deliver: async (results: AlertEvaluationResult[]) => void delivered.push(...results.map((r) => `${r.rule_name} ${r.kind}`)),
      } as never);

    const first = pass(0);
    try {
      await vi.waitFor(() => expect(delivered).toEqual(['fine triggered']), { timeout: 4000 });
      // The next minute: the other organization is checked again, the slow rule is not started twice.
      await pass(10);
      expect(delivered).toEqual(['fine triggered', 'fine resolved']);
      expect(slowRuns).toBe(1);
    } finally {
      release();
      await first;
    }
    expect(delivered).toEqual(['fine triggered', 'fine resolved', 'slow triggered']);
  });

  it('runs one query of an organization at a time', async () => {
    const { rule } = await logRule();
    await Promise.all(['b', 'c', 'd'].map((name) => anotherRule(rule, name)));
    let running = 0;
    let peak = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      return { count: 0 };
    });
    await Promise.all([run(0), run(0)]);
    expect(peak).toBe(1);
  });
});
