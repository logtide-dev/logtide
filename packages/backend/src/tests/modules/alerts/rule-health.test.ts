import { describe, it, expect, afterEach, vi } from 'vitest';
import { QueryTimeoutError } from '@logtide/reservoir';
import { db, pool } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { logAlertConcurrency } from '../../../modules/alerts/log-pass.js';
import { ProcessLock } from '../../../modules/alerts/process-lock.js';
import { withinReadLimit } from '../../../modules/alerts/query-limit.js';
import { claimChecksMessages, dueMessages } from '../../../modules/alerts/rule-health.js';
import { Slots } from '../../../utils/slots.js';
import { createTestAlertRule, createTestContext } from '../../helpers/factories.js';
import { getRuleRow } from './lifecycle-test-helpers.js';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('../../../queue/connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../queue/connection.js')>()),
  createQueue: () => ({ add }),
}));

const NOW = new Date('2026-12-20T12:00:00.000Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

type Checks = { failingSince?: string; told?: boolean; toldAt?: string; recoveredAt?: string };
const rule = (id: string, checks: Checks, o: { last_error?: string | null; snoozed_until?: Date | null } = {}) => ({
  id,
  last_error: checks.failingSince ? 'The query failed.' : null,
  snoozed_until: null,
  metadata: { packId: 'x', checks },
  ...o,
});
const due = (...rules: ReturnType<typeof rule>[]) => {
  const { failing, recovered } = dueMessages(rules, NOW);
  return { failing: failing.map((r) => r.id), recovered: recovered.map((r) => r.id) };
};

afterEach(() => {
  vi.restoreAllMocks();
  add.mockReset();
});

describe('which rules are due in a message', () => {
  it('a rule that has been failing for 15 minutes', () => {
    expect(due(rule('a', { failingSince: ago(15) }), rule('b', { failingSince: ago(14) })).failing).toEqual(['a']);
  });

  it('not while it is snoozed, nor just after an edit that has not been tried yet', () => {
    const later = new Date(NOW.getTime() + 60_000);
    expect(due(rule('a', { failingSince: ago(60) }, { snoozed_until: later })).failing).toEqual([]);
    expect(due(rule('a', { failingSince: ago(60) }, { last_error: null })).failing).toEqual([]);
  });

  it('the rules of the half hour after a message share the next one', () => {
    const told = rule('a', { failingSince: ago(60), told: true, toldAt: ago(29) });
    const late = [rule('b', { failingSince: ago(20) }), rule('c', { failingSince: ago(40) })];
    expect(due(told, ...late).failing).toEqual([]);
    told.metadata.checks.toldAt = ago(30);
    expect(due(told, ...late).failing).toEqual(['b', 'c']);
  });

  it('a rule that failed and recovered is told again after six hours at the earliest', () => {
    expect(due(rule('a', { failingSince: ago(60), toldAt: ago(359) })).failing).toEqual([]);
    expect(due(rule('a', { failingSince: ago(60), toldAt: ago(360) })).failing).toEqual(['a']);
  });

  it('rules that work again wait a while for the others of the message', () => {
    const still = rule('b', { failingSince: ago(90), told: true, toldAt: ago(60) });
    expect(due(rule('a', { told: true, toldAt: ago(60), recoveredAt: ago(1) }), still).recovered).toEqual([]);
    expect(due(rule('a', { told: true, toldAt: ago(60), recoveredAt: ago(15) }), still).recovered).toEqual(['a']);
    expect(due(rule('a', { told: true, toldAt: ago(60), recoveredAt: ago(1) })).recovered).toEqual(['a']);
  });
});

describe('what is told about the rules in the database', () => {
  const setChecks = (id: string, organizationId: string, checks: Checks, o: Record<string, unknown> = {}) =>
    db
      .updateTable('alert_rules')
      .set({ metadata: { packId: 'x', checks }, last_error: checks.failingSince ? 'The query failed.' : null, ...o })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .execute();

  async function failingRule(checks: Checks, o: Record<string, unknown> = {}) {
    const { organization, project } = await createTestContext();
    const created = await createTestAlertRule({ organizationId: organization.id, projectId: project.id, name: 'Burst' });
    await setChecks(created.id, organization.id, checks, o);
    return { organization, rule: created };
  }

  it('two workers tell once, and the other metadata of the rule stays', async () => {
    const { organization, rule: r } = await failingRule({ failingSince: ago(20) }, { state: 'firing' });
    const told = (await Promise.all([claimChecksMessages(organization.id, NOW), claimChecksMessages(organization.id, NOW)])).flat();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      kind: 'checks_failing',
      still_failing: 1,
      rules: [{ id: r.id, firing: true, since: ago(20), error: 'The query failed.' }],
    });
    expect((await getRuleRow(r.id)).metadata).toEqual({
      packId: 'x',
      checks: { failingSince: ago(20), told: true, toldAt: NOW.toISOString() },
    });
  });

  it('reads only the rules of its organization', async () => {
    await failingRule({ failingSince: ago(20) });
    const other = await createTestContext();
    expect(await claimChecksMessages(other.organization.id, NOW)).toEqual([]);
  });

  it('turning off a rule people were told about closes the message, another one says nothing', async () => {
    const told = await failingRule({ failingSince: ago(60), told: true, toldAt: ago(40) });
    await alertsService.updateAlertRule(told.rule.id, told.organization.id, { enabled: false });
    expect(add.mock.calls.map(([name, data]) => [name, data.kind, data.still_failing])).toEqual([['send-checks', 'checks_stopped', 0]]);
    expect(await getRuleRow(told.rule.id)).toMatchObject({ enabled: false, last_error: null, metadata: { packId: 'x' } });
    expect((await getRuleRow(told.rule.id)).metadata).not.toHaveProperty('checks');

    add.mockClear();
    const quiet = await failingRule({ failingSince: ago(5) });
    await alertsService.deleteAlertRule(quiet.rule.id, quiet.organization.id);
    expect(add).not.toHaveBeenCalled();
  });
});

describe('bounds of the pass', () => {
  it('leaves most of the pool to everyone else, and never a single place', () => {
    expect(logAlertConcurrency(5, 20)).toBe(5);
    expect(logAlertConcurrency(16, 20)).toBe(5);
    expect(logAlertConcurrency(5, 5)).toBe(2);
  });

  it('gives up reads that last too long, whatever they answer later', async () => {
    let signal!: AbortSignal;
    const read = withinReadLimit((s) => {
      signal = s;
      return new Promise((resolve) => setTimeout(resolve, 100));
    }, 20);
    await expect(read).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(signal.aborted).toBe(true);
    expect(await withinReadLimit(async () => 7, 1000)).toBe(7);
  });

  it('a baseline that was given up starts no further query', async () => {
    const { baselineCalculator } = await import('../../../modules/alerts/baseline-calculator.js');
    const abort = new AbortController();
    const count = vi.spyOn(reservoir, 'count').mockImplementation(async () => {
      abort.abort(new QueryTimeoutError(1));
      return { count: 1 };
    });
    await expect(
      baselineCalculator.calculate('percentile_p95', ['p'], ['error'], null, [{ key: 'env', op: 'equals', value: 'x' }], abort.signal)
    ).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(count.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('slots are taken in turn and given back after an error', async () => {
    const slots = new Slots(1);
    const order: number[] = [];
    const runs = [1, 2, 3].map((n) =>
      slots.run(async () => {
        order.push(n);
        await new Promise((r) => setTimeout(r, 5));
        if (n === 2) throw new Error('two');
      })
    );
    expect((await Promise.allSettled(runs)).map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(order).toEqual([1, 2, 3]);
    expect(await slots.run(async () => 'free')).toBe('free');
  });

  it('the lock is shared inside a process and refused to another one', async () => {
    const lock = new ProcessLock('test-process-lock');
    const other = await pool.connect();
    const takenByOther = async () => {
      await other.query('BEGIN');
      const { rows } = await other.query("SELECT pg_try_advisory_xact_lock(hashtext('test-process-lock')) AS acquired");
      return rows[0].acquired as boolean;
    };
    try {
      let end!: () => void;
      const long = lock.run(() => new Promise<string>((resolve) => (end = () => resolve('long'))));
      expect(await lock.run(async () => 'short')).toBe('short');
      // The long run still holds it.
      expect(await takenByOther()).toBe(false);
      await other.query('ROLLBACK');
      end();
      expect(await long).toBe('long');

      expect(await takenByOther()).toBe(true);
      expect(await lock.run(async () => 'mine')).toBeNull();
      await other.query('ROLLBACK');
      expect(await lock.run(async () => 'mine')).toBe('mine');
    } finally {
      other.release();
    }
  });
});
