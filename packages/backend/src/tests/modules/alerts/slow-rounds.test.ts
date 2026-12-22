import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { QueryTimeoutError } from '@logtide/reservoir';
import { db } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { hooks } from '../../../hooks/index.js';
import { databaseStore } from '../../../modules/alerts/log-pass.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { nextTry, OrganizationTurns, roundOf } from '../../../modules/alerts/slow-rounds.js';
import { createTestAlertRule, createTestContext, createTestProject } from '../../helpers/factories.js';
import { getRuleRow } from './lifecycle-test-helpers.js';

const T0 = new Date('2026-12-20T10:00:30.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Rules of one organization that have timed out for hours. The first failed most recently. */
async function slowRules(count: number, minute: number, o: Parameters<typeof createTestAlertRule>[0] = {}) {
  const ctx = await createTestContext();
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const rule = await createTestAlertRule({
      organizationId: ctx.organization.id, projectId: ctx.project.id, name: `slow ${i}`, threshold: 1, timeWindow: 5, level: ['error'], service: `s${i}`, ...o,
    });
    await db.updateTable('alert_rules')
      .set({
        consecutive_timeouts: 3, last_error: 'x', last_error_at: at(minute - 5),
        metadata: { checks: { failingSince: at(minute - 500 - i * 10).toISOString() } },
      })
      .where('id', '=', rule.id).where('organization_id', '=', ctx.organization.id).execute();
    ids.push(rule.id);
  }
  return { ...ctx, ids };
}

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => {
  hooks.clear();
  vi.restoreAllMocks();
});

describe('who is next', () => {
  const rule = (id: string, organization: string, round: number, workedAt = 0) => ({
    id, organization_id: organization, metadata: { slowRound: round }, last_evaluated_at: new Date(T0.getTime() + workedAt),
  });
  const next = (rules: ReturnType<typeof rule>[], last: Record<string, number>, busy: string[] = [], turns = new OrganizationTurns()) => {
    const found = nextTry(rules, new Map(Object.entries(last)), new Set(busy), turns);
    return found && [found.rule.id, found.round];
  };

  it('a rule tried in this round waits for the next, however recently it worked', () => {
    expect(next([rule('a', 'x', 4, 1000), rule('b', 'x', 3)], { x: 4 })).toEqual(['b', 4]);
    expect(next([rule('a', 'x', 4, 1000), rule('b', 'x', 4)], { x: 4 })).toEqual(['a', 5]);
  });

  it('the round of a busy organization holds nobody else up', () => {
    const rules = [rule('a', 'x', 4), rule('b', 'y', 3)];
    expect(next(rules, { x: 4, y: 9 }, ['y'])).toEqual(['a', 5]);
    expect(next(rules, { x: 4, y: 9 }, ['x', 'y'])).toBeNull();
  });

  it('organizations take turns of half a minute, and in one the rule that worked last goes first', () => {
    const rules = [rule('a', 'x', 3, 9000), rule('b', 'x', 3, 1000), rule('c', 'y', 3, 0)];
    const last = { x: 4, y: 4 };
    const turns = new OrganizationTurns();
    turns.look(['x', 'y']);
    expect(next(rules, last, [], turns)).toEqual(['a', 4]);
    turns.used('x', 29_000);
    expect(next(rules, last, [], turns)).toEqual(['a', 4]);
    turns.used('x', 1_000);
    expect(next(rules, last, [], turns)).toEqual(['c', 4]);
    turns.used('y', 30_000);
    expect(next(rules, last, [], turns)).toEqual(['a', 4]);
  });

  it('an organization that is new in line goes behind those that wait', () => {
    const turns = new OrganizationTurns();
    turns.look(['x', 'y']);
    turns.used('x', 30_000);
    turns.look(['x', 'y', 'z']);
    const rules = [rule('a', 'x', 0), rule('b', 'y', 0), rule('c', 'z', 0, 9000)];
    expect(next(rules, {}, [], turns)).toEqual(['b', 1]);
    turns.used('y', 30_000);
    expect(next(rules, {}, [], turns)).toEqual(['a', 1]);
    turns.used('x', 30_000);
    expect(next(rules, {}, [], turns)).toEqual(['c', 1]);
  });
});

describe('the line in the database', () => {
  it('of two workers one has the try, with the rule as it is now', async () => {
    const { organization, ids } = await slowRules(1, 0);
    const listed = await getRuleRow(ids[0]);
    await alertsService.updateAlertRule(ids[0], organization.id, { name: 'renamed' });
    const taken = await Promise.all([databaseStore.startTry(listed, 1), databaseStore.startTry(listed, 1)]);
    expect(taken.filter(Boolean)).toMatchObject([{ id: ids[0], name: 'renamed' }]);
    const row = await getRuleRow(ids[0]);
    expect(roundOf(row)).toBe(1);
    expect(row.metadata).toHaveProperty('checks');
    // Switched off and on again it has still had its try.
    await alertsService.updateAlertRule(ids[0], organization.id, { enabled: false });
    expect(await databaseStore.startTry(listed, 2)).toBeUndefined();
    await alertsService.updateAlertRule(ids[0], organization.id, { enabled: true });
    expect(roundOf(await getRuleRow(ids[0]))).toBe(1);
  });

  it.each([0, 3])('eight slow rules of one organization all get their tries, with %i others like it', async (others) => {
    // 150 times faster than real, and a day of its own. The turns of the organizations are measured too: on the same clock.
    const elapsed = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed() * 150);
    const DAY = (others + 1) * 24 * 60;
    const mine = await slowRules(8, DAY);
    for (let i = 0; i < others; i++) await slowRules(8, DAY);
    const tries = Array<number>(8).fill(0);
    let end = false;
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ projectId, service }) => {
      if (end) return { count: 0 };
      if (projectId === mine.project.id) tries[Number(/s(\d)/.exec(JSON.stringify(service))![1])]++;
      await tick(200);
      throw new QueryTimeoutError(30_000);
    });
    const passes: Array<Promise<unknown>> = [];
    for (let minute = 0; minute < 40; minute++) {
      passes.push(alertsService.checkAlertRules({ now: at(DAY + minute) }));
      await tick(400);
    }
    const seen = [...tries];
    end = true;
    await Promise.all(passes);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(1);
    expect(Math.max(...seen) - Math.min(...seen)).toBeLessThanOrEqual(1);
  }, 60_000);

  it('a slow rule for the whole organization reads the projects there are when it is tried', async () => {
    const DAY = 10 * 24 * 60;
    const { organization } = await slowRules(4, DAY, { projectId: null });
    let added = '';
    const read: boolean[] = [];
    vi.spyOn(reservoir, 'count').mockImplementation(async ({ projectId }) => {
      if (read.length === 0) added = (await createTestProject({ organizationId: organization.id })).id;
      read.push([projectId].flat().includes(added));
      throw new QueryTimeoutError(30_000);
    });
    await alertsService.checkAlertRules({ now: at(DAY) });
    expect(read).toEqual([false, true, true, true]);
  });

  it.each(['threshold', 'rate_of_change'] as const)('a slow %s rule on a project of another organization reads nothing and tells nobody', async (alertType) => {
    const DAY = 20 * 24 * 60;
    const other = await createTestContext();
    const { ids } = await slowRules(1, DAY, {
      projectId: other.project.id, alertType,
      ...(alertType === 'rate_of_change' && { baselineType: 'rolling_7d_avg', deviationMultiplier: 2, minBaselineValue: 1 }),
    });
    const count = vi.spyOn(reservoir, 'count').mockResolvedValue({ count: 100 });
    const read = vi.spyOn(databaseStore, 'projectsOf');
    expect(await alertsService.checkAlertRules({ now: at(DAY) })).toEqual([]);
    expect(count).not.toHaveBeenCalled();
    // Once for the pass, once at the try.
    expect(read).toHaveBeenCalledTimes(2);
    expect(await getRuleRow(ids[0])).toMatchObject({ state: 'ok', consecutive_timeouts: 0, last_error: null });
  });

  it('a slow rule a hook holds back is asked for once a pass, and does not stop the line', async () => {
    const DAY = 40 * 24 * 60;
    const held = await slowRules(1, DAY);
    await slowRules(1, DAY);
    const asked = vi.fn();
    hooks.register('beforeAlertEvaluation', async (ctx) => {
      if (ctx.ruleId !== held.ids[0]) return;
      asked();
      throw new Error('over the limit');
    });
    const count = vi.spyOn(reservoir, 'count').mockResolvedValue({ count: 0 });
    await alertsService.checkAlertRules({ now: at(DAY) });
    expect(asked).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledTimes(1);
  });

  it('healthy rules share one read of the projects', async () => {
    const DAY = 30 * 24 * 60;
    for (let i = 0; i < 3; i++) {
      const ctx = await createTestContext();
      for (let r = 0; r < 4; r++) {
        await createTestAlertRule({ organizationId: ctx.organization.id, projectId: r % 2 ? ctx.project.id : null, name: `r${r}`, threshold: 1, timeWindow: 5, level: ['error'] });
      }
    }
    const count = vi.spyOn(reservoir, 'count').mockResolvedValue({ count: 0 });
    const read = vi.spyOn(databaseStore, 'projectsOf');
    await alertsService.checkAlertRules({ now: at(DAY) });
    expect(count).toHaveBeenCalledTimes(12);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
