import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { QueryTimeoutError } from '@logtide/reservoir';
import { db, pool } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { hooks } from '../../../hooks/index.js';
import { alertsService, AlertsService } from '../../../modules/alerts/service.js';
import { baselineCalculator } from '../../../modules/alerts/baseline-calculator.js';
import { takeLock } from '../../../modules/alerts/process-lock.js';
import { allowEvaluations, stopEvaluations } from '../../../modules/alerts/query-limit.js';
import { dueWindows } from '../../../modules/alerts/minute-windows.js';
import { minuteIsOver } from '../../../modules/alerts/checks-state.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import type { AlertEvaluationResult } from '../../../modules/alerts/types.js';
import { createTestAlertRule, createTestContext } from '../../helpers/factories.js';
import { getRuleRow } from './lifecycle-test-helpers.js';

const T0 = new Date('2026-12-20T10:00:30.000Z');
const at = (minutes: number, seconds = 0) => new Date(T0.getTime() + minutes * 60_000 + seconds * 1000);

async function logRule(o: Parameters<typeof createTestAlertRule>[0] = {}) {
  const ctx = await createTestContext();
  const rule = await createTestAlertRule({
    organizationId: ctx.organization.id, projectId: ctx.project.id, name: 'Burst', threshold: 1, timeWindow: 5, level: ['error'], ...o,
  });
  return { ...ctx, rule };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(incidentsService, 'openOrUpdateFromSource').mockResolvedValue({ incident: { id: null } as never, created: true });
  vi.spyOn(incidentsService, 'resolveFromSource').mockResolvedValue(null as never);
});

afterEach(() => {
  allowEvaluations();
  hooks.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('several workers', () => {
  it('a rule is evaluated once a minute, whoever does it', async () => {
    await logRule();
    const count = vi.spyOn(reservoir, 'count').mockResolvedValue({ count: 0 });
    await alertsService.checkAlertRules({ now: at(0) });
    await alertsService.checkAlertRules({ now: at(0, 20) });
    expect(count).toHaveBeenCalledTimes(1);
    await alertsService.checkAlertRules({ now: at(1) });
    expect(count).toHaveBeenCalledTimes(2);
  });

  /** Evaluations of each rule, as seconds from the start, for passes that start at `starts`. */
  async function evaluationsAt(starts: number[], rules: number, secondsEach: number): Promise<Map<string, number[]>> {
    const { rule } = await logRule({ service: 'rule-0', timeWindow: 1 });
    for (let i = 1; i < rules; i++) {
      await createTestAlertRule({
        organizationId: rule.organization_id, projectId: rule.project_id, name: `r${i}`, threshold: 1, timeWindow: 1, level: ['error'], service: `rule-${i}`,
      });
    }
    const seen = new Map<string, number[]>();
    vi.useFakeTimers({ toFake: ['Date'], now: T0 });
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ service }) => {
      const name = String([service].flat()[0]);
      seen.set(name, [...(seen.get(name) ?? []), (Date.now() - T0.getTime()) / 1000]);
      vi.setSystemTime(Date.now() + secondsEach * 1000);
      return { count: 0 };
    });
    for (const start of starts) {
      vi.setSystemTime(T0.getTime() + start * 1000);
      await alertsService.checkAlertRules({});
    }
    vi.useRealTimers();
    return seen;
  }
  const minutes = Array.from({ length: 10 }, (_, k) => k * 60);

  it.each([0, 10, 25, 40, 55])('a lane that crosses a minute does not make the next pass skip its rules (start at :%i)', async (second) => {
    const seen = await evaluationsAt(minutes.map((m) => m + second - 30), 4, 4);
    expect([...seen.values()].map((times) => times.length)).toEqual([10, 10, 10, 10]);
  });

  it('a lane that takes most of a minute loses no rule', async () => {
    const seen = await evaluationsAt(minutes, 10, 4);
    for (const times of seen.values()) {
      expect(times).toHaveLength(10);
      expect(Math.max(...times.slice(1).map((t, i) => t - times[i]))).toBeLessThanOrEqual(64);
    }
  });

  it.each([1, 10, 20, 29, 30, 31, 34, 36, 45, 59])('two workers %i seconds apart settle at one evaluation a minute', async (apart) => {
    const seen = await evaluationsAt(minutes.flatMap((m) => [m, m + apart]).sort((a, b) => a - b), 2, 3);
    for (const times of seen.values()) {
      // At most one more, until they have settled.
      expect(times.length).toBeGreaterThanOrEqual(10);
      expect(times.length).toBeLessThanOrEqual(11);
      const gaps = times.slice(1).map((t, i) => t - times[i]);
      expect(Math.max(...gaps)).toBeLessThanOrEqual(65);
    }
  });

  // Moved back by up to two and a half minutes it takes the last check for one that is still to come.
  it.each([[-30, 2], [-90, 3], [-150, 4], [-600, 2], [-3600, 2], [600, 2]])('a clock moved by %i s costs at most %i minutes', async (jump, atMost) => {
    const seen = await evaluationsAt(minutes.map((m) => (m < 300 ? m : m + jump)), 1, 0);
    const times = [...seen.values()][0];
    expect(times.slice(0, 5)).toEqual([0, 60, 120, 180, 240]);
    const real = times.map((t, i) => (i < 5 ? t : t - jump));
    expect(Math.max(...real.slice(1).map((t, i) => t - real[i]))).toBeLessThanOrEqual(atMost * 60);
  });

  it('the clocks of two workers may differ, a clock moved back stops nothing', () => {
    const evaluated = { last_evaluated_at: at(0) };
    expect(minuteIsOver(evaluated, at(0, -20))).toBe(false);
    expect(minuteIsOver(evaluated, at(0, 20))).toBe(false);
    expect(minuteIsOver(evaluated, at(0, 50))).toBe(true);
    expect(minuteIsOver(evaluated, at(-60))).toBe(true);
    const minutes = (now: Date) => dueWindows(evaluated, now).map((t) => (t.getTime() - T0.getTime()) / 60_000);
    expect(minutes(at(-1))).toEqual([]);
    expect(minutes(at(0, 20))).toEqual([]);
    expect(minutes(at(1))).toEqual([1]);
    expect(minutes(at(2))).toEqual([1, 2]);
    // After a long gap the last few, never all of them.
    expect(minutes(at(30))).toEqual([28, 29, 30]);
    expect(minutes(at(-60))).toEqual([-60]);
    expect(dueWindows({ last_evaluated_at: null }, at(5))).toEqual([at(5)]);
  });

  it('an anomaly is as sustained with two workers as with one', async () => {
    vi.spyOn(baselineCalculator, 'calculate').mockResolvedValue({ value: 10, samplesUsed: 1 });
    vi.spyOn(baselineCalculator, 'getCurrentHourlyRate').mockResolvedValue(100);
    const firedAt = async (workers: AlertsService[]) => {
      const { rule } = await logRule({
        alertType: 'rate_of_change', baselineType: 'same_day_last_week', deviationMultiplier: 2, minBaselineValue: 1, sustainedMinutes: 5,
      });
      for (let minute = 0; minute < 15; minute++) {
        const results = await workers[minute % workers.length].checkAlertRules({ now: at(minute) });
        if (results.some((r) => r.rule_id === rule.id && r.kind === 'triggered')) {
          expect((await getRuleRow(rule.id)).metadata ?? {}).not.toHaveProperty('sustained');
          return minute;
        }
      }
      return null;
    };
    expect(await firedAt([new AlertsService()])).toBe(4);
    expect(await firedAt([new AlertsService(), new AlertsService()])).toBe(4);
  });

  it('a lock knows when its connection is gone, and is free again then', async () => {
    const lock = (await takeLock('test-lock'))!;
    expect(await lock.alive()).toBe(true);
    expect(await takeLock('test-lock')).toBeNull();
    const { rows } = await pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND objid = (hashtext('test-lock')::bigint & 4294967295)::oid`
    );
    expect(rows).toHaveLength(1);
    await vi.waitFor(async () => expect(await lock.alive()).toBe(false));
    await lock.release();
    const again = await takeLock('test-lock');
    expect(again).not.toBeNull();
    await again!.release();
  });
});

describe('after an outage', () => {
  it('healthy rules are checked again soon, whatever the number of rules that never work', async () => {
    // 75 times faster than real: a slow query is 30 s in 400 ms, a pass starts every 800 ms. Any faster
    // and the time the database really takes would count for minutes.
    const SLOW_MS = 400;
    const scenes = async (count: number, name: string) => {
      const all: Array<Awaited<ReturnType<typeof logRule>>> = [];
      for (let i = 0; i < count; i++) all.push(await logRule({ name }));
      return all;
    };
    const slow = await scenes(10, 'never works');
    const healthy = await scenes(3, 'healthy');
    const many = async (scenes: typeof slow, each: number) => {
      for (const { rule } of scenes) {
        for (let i = 1; i < each; i++) {
          await createTestAlertRule({ organizationId: rule.organization_id, projectId: rule.project_id, name: `${rule.name} ${i}`, threshold: 1, timeWindow: 5, level: ['error'] });
        }
      }
    };
    await many(slow, 3);
    await many(healthy, 20);
    const mark = (scenes: typeof slow, failingSince: Date, workedAt: Date | null) =>
      db.updateTable('alert_rules')
        .set({ consecutive_timeouts: 3, last_error: 'x', last_error_at: at(-3), last_evaluated_at: workedAt, metadata: { checks: { failingSince: failingSince.toISOString() } } })
        .where('organization_id', 'in', scenes.map((s) => s.organization.id))
        .execute();
    await mark(slow, at(-600), null);
    await mark(healthy, at(-20), at(-21));

    const healthyProjects = new Set(healthy.map((s) => s.project.id));
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ projectId }) => {
      if (healthyProjects.has(projectId as string)) return { count: 0 };
      await new Promise((r) => setTimeout(r, SLOW_MS));
      throw new QueryTimeoutError(30_000);
    });
    const failing = () =>
      db.selectFrom('alert_rules').select((eb) => eb.fn.countAll().as('n')).where('organization_id', 'in', healthy.map((s) => s.organization.id))
        .where('last_error', 'is not', null).executeTakeFirstOrThrow().then((r) => Number(r.n));
    const passes: Array<Promise<unknown>> = [];
    let minute = 0;
    while (minute < 20 && (await failing()) > 0) {
      passes.push(alertsService.checkAlertRules({ now: at(minute++) }));
      await new Promise((r) => setTimeout(r, 2 * SLOW_MS));
    }
    expect(minute).toBeLessThanOrEqual(5);
    await Promise.all(passes);
  }, 30_000);

  it('a rule that waits for its turn for a quarter of an hour is told', async () => {
    // A day of its own: the pass remembers the outage of the test before.
    const DAY = 24 * 60;
    const holding = await logRule({ name: 'holds the only slow place' });
    const waiting = await logRule({ name: 'waits' });
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(new QueryTimeoutError(30_000));
    await alertsService.checkAlertRules({ now: at(DAY) });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    count.mockImplementation(async () => {
      await gate;
      throw new QueryTimeoutError(30_000);
    });
    const told: Array<[number, string]> = [];
    const passes: Array<Promise<unknown>> = [];
    for (let minute = 1; minute <= 20; minute++) {
      passes.push(
        alertsService.checkAlertRules({
          now: at(DAY + minute),
          deliver: async (results) => {
            for (const r of results) if (r.kind === 'checks_failing') told.push([minute, r.organization_id]);
          },
        })
      );
      await new Promise((r) => setTimeout(r, 40));
    }
    release();
    await Promise.all(passes);
    expect(told.map(([, id]) => id).sort()).toEqual([holding.organization.id, waiting.organization.id].sort());
    expect(Math.max(...told.map(([minute]) => minute))).toBeLessThanOrEqual(16);
  }, 30_000);
});

describe('telling people while every place is taken', () => {
  it('a quarter of an hour is a quarter of an hour, however many organizations time out', async () => {
    const DAY = 5 * 24 * 60;
    const orgs: string[] = [];
    for (let i = 0; i < 12; i++) orgs.push((await logRule({ name: `rule ${i}` })).organization.id);
    let end = false;
    // Two places for twelve organizations: a query holds one for much longer than a pass.
    vi.spyOn(reservoir, 'count').mockImplementation(async () => {
      if (!end) await new Promise((r) => setTimeout(r, 100));
      throw new QueryTimeoutError(30_000);
    });
    const told = new Map<string, number>();
    const triedFirst = new Map<string, number>();
    const passes: Array<Promise<unknown>> = [];
    for (let minute = 0; minute < 40; minute++) {
      passes.push(
        alertsService.checkAlertRules({
          now: at(DAY + minute),
          deliver: async (results) => {
            for (const r of results) if (r.kind === 'checks_failing' && !told.has(r.organization_id)) told.set(r.organization_id, minute);
          },
        })
      );
      await new Promise((r) => setTimeout(r, 60));
      for (const row of await db.selectFrom('alert_rules').select('organization_id').where('organization_id', 'in', orgs).where('last_error', 'is not', null).execute()) {
        if (!triedFirst.has(row.organization_id)) triedFirst.set(row.organization_id, minute);
      }
    }
    end = true;
    await Promise.all(passes);
    expect(told.size).toBe(12);
    for (const id of orgs) expect(told.get(id)! - triedFirst.get(id)!).toBeLessThanOrEqual(17);
  }, 40_000);
});

describe('what a pass leaves to everyone else', () => {
  it('asks for at most two connections a rule and one for the lock, however many reads a baseline needs', async () => {
    const filters = JSON.stringify([{ key: 'env', op: 'equals', value: 'prod' }]);
    for (let i = 0; i < 6; i++) {
      const { rule } = await logRule({ alertType: 'rate_of_change', baselineType: 'rolling_7d_avg', deviationMultiplier: 2, minBaselineValue: 1 });
      await db.updateTable('alert_rules').set({ metadata_filters: filters as never }).where('id', '=', rule.id)
        .where('organization_id', '=', rule.organization_id).execute();
      await logRule();
    }
    // In use and still wanted, once the pool has given out what it has at hand.
    let demand = 0;
    const look = () => (demand = Math.max(demand, pool.totalCount - pool.idleCount + pool.waitingCount));
    const watch = setInterval(look, 1);
    const real = reservoir.count.bind(reservoir);
    let reads = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async (params) => {
      reads++;
      const result = real(params);
      setImmediate(look);
      return result;
    });
    await alertsService.checkAlertRules({ now: at(0) });
    clearInterval(watch);
    expect(reads).toBeGreaterThan(6 * 7);
    expect(demand).toBeGreaterThan(1);
    // Two rules at once with the pool of the tests.
    expect(demand).toBeLessThanOrEqual(2 * 2 + 1);
  });

  it('a hook that never answers costs its rule, not the lane', async () => {
    const { rule } = await logRule({ name: 'stuck' });
    await createTestAlertRule({ organizationId: rule.organization_id, projectId: rule.project_id, name: 'fine', threshold: 1, level: ['error'] });
    hooks.register('beforeAlertEvaluation', (ctx) => (ctx.ruleId === rule.id ? new Promise<void>(() => {}) : Promise.resolve()));
    vi.spyOn(reservoir, 'count').mockResolvedValue({ count: 3 });
    const results = await alertsService.checkAlertRules({ now: at(0) });
    expect(results.map((r) => r.rule_name)).toEqual(['fine']);
  }, 20_000);
});

describe('messages the queue takes late', () => {
  it('a rule that works again meanwhile gets both messages', async () => {
    await logRule();
    const count = vi.spyOn(reservoir, 'count').mockRejectedValue(new Error('down'));
    const reached: string[] = [];
    let late: Promise<void> | undefined;
    const deliver = async (results: AlertEvaluationResult[]) => {
      const kinds = results.map((r) => r.kind as string);
      if (!late) {
        late = new Promise<void>((r) => setTimeout(r, 10_500)).then(() => void reached.push(...kinds));
        return late;
      }
      reached.push(...kinds);
    };
    for (let minute = 0; minute <= 15; minute++) await alertsService.checkAlertRules({ now: at(minute), deliver });
    expect(reached).toEqual([]);
    count.mockResolvedValue({ count: 0 });
    await alertsService.checkAlertRules({ now: at(16), deliver });
    await late;
    await vi.waitFor(async () => {
      const { rows } = await pool.query(`SELECT 1 FROM alert_rules WHERE metadata->'checks'->>'told' = 'true'`);
      expect(rows).toHaveLength(1);
    });
    for (let minute = 17; minute <= 40; minute++) await alertsService.checkAlertRules({ now: at(minute), deliver });
    expect(reached).toEqual(['checks_failing', 'checks_recovered']);
  }, 30_000);
});

describe('an edited anomaly rule', () => {
  it('starts to count again', async () => {
    vi.spyOn(baselineCalculator, 'calculate').mockResolvedValue({ value: 10, samplesUsed: 1 });
    vi.spyOn(baselineCalculator, 'getCurrentHourlyRate').mockResolvedValue(100);
    const { rule, organization } = await logRule({
      alertType: 'rate_of_change', baselineType: 'same_day_last_week', deviationMultiplier: 2, minBaselineValue: 1, sustainedMinutes: 5,
    });
    for (let minute = 0; minute < 4; minute++) await alertsService.checkAlertRules({ now: at(minute) });
    await alertsService.updateAlertRule(rule.id, organization.id, { service: 'another' });
    expect((await getRuleRow(rule.id)).metadata ?? {}).not.toHaveProperty('sustained');
    expect(await alertsService.checkAlertRules({ now: at(4) })).toEqual([]);
  });
});

describe('shutdown', () => {
  it('waits for the notifications of a rule that already changed, and changes no other', async () => {
    const fired = await logRule({ name: 'fired' });
    const reading = await logRule({ name: 'reading' });
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ projectId }) =>
      projectId === reading.project.id ? new Promise(() => {}) : { count: 3 }
    );
    const queued: string[] = [];
    let handingOver!: () => void;
    const started = new Promise<void>((resolve) => (handingOver = resolve));
    const pass = alertsService.checkAlertRules({
      now: at(0),
      deliver: async (results: AlertEvaluationResult[]) => {
        handingOver();
        await new Promise((r) => setTimeout(r, 100));
        queued.push(...results.map((r) => r.rule_name));
      },
    });
    await started;
    await vi.waitFor(() => expect(vi.mocked(reservoir.count)).toHaveBeenCalledTimes(2));
    await stopEvaluations();
    expect(queued).toEqual(['fired']);
    await pass;
    expect((await getRuleRow(fired.rule.id)).state).toBe('firing');
    expect(await getRuleRow(reading.rule.id)).toMatchObject({ state: 'ok', last_error: null, last_evaluated_at: null });
    expect(await alertsService.checkAlertRules({ now: at(1) })).toEqual([]);
  });
});
