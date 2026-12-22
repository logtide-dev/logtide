import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db, pool } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { hooks } from '../../../hooks/index.js';
import { alertsService, AlertsService } from '../../../modules/alerts/service.js';
import { baselineCalculator } from '../../../modules/alerts/baseline-calculator.js';
import { takeLock } from '../../../modules/alerts/process-lock.js';
import { allowEvaluations, stopEvaluations } from '../../../modules/alerts/query-limit.js';
import { evaluatedThisMinute } from '../../../modules/alerts/rule-health.js';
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

  it('the clocks of two workers may differ, a clock moved back stops nothing', () => {
    const evaluated = { last_evaluated_at: at(0) };
    expect(evaluatedThisMinute(evaluated, at(-1))).toBe(true);
    expect(evaluatedThisMinute(evaluated, at(0, 10))).toBe(true);
    expect(evaluatedThisMinute(evaluated, at(1))).toBe(false);
    expect(evaluatedThisMinute(evaluated, at(-60))).toBe(false);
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
