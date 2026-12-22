import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { QueryTimeoutError, RegexNotSupportedError } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import type { AlertEvaluationResult } from '../../../modules/alerts/types.js';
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

  it('waits longer after each timeout, as span rules do', async () => {
    const { rule } = await logRule();
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(timeout());
    const attempts: number[] = [];
    for (let minute = 0; minute <= 31; minute++) {
      const before = count.mock.calls.length;
      await run(minute);
      if (count.mock.calls.length > before) attempts.push(minute);
    }
    expect(attempts).toEqual([0, 1, 3, 7, 15, 30]);
    expect((await getRuleRow(rule.id)).last_error).toContain('checked every 15 minutes');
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
    expect(back.map(({ minute, result }) => [minute, result.kind])).toEqual([[61, 'checks_recovered']]);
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
    expect(await everyMinute(21, 40)).toHaveLength(1);
  });

  it('a rule that fails on and off is not a message each time', async () => {
    await logRule();
    const count = vi.spyOn(reservoir, 'count');
    let messages = 0;
    for (let cycle = 0; cycle < 6; cycle++) {
      count.mockRejectedValue(new Error('down'));
      messages += (await everyMinute(cycle * 30, cycle * 30 + 19)).length;
      count.mockResolvedValue({ count: 0 });
      messages += (await everyMinute(cycle * 30 + 20, cycle * 30 + 29)).length;
    }
    expect(messages).toBe(2);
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
