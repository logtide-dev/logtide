import { describe, it, expect, afterEach, vi } from 'vitest';
import { QueryTimeoutError } from '@logtide/reservoir';
import { db, pool } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { logAlertConcurrency } from '../../../modules/alerts/log-pass.js';
import { ProcessLock } from '../../../modules/alerts/process-lock.js';
import { RULE_CONNECTIONS, withinReadLimit } from '../../../modules/alerts/query-limit.js';
import { spanAlertConcurrency } from '../../../modules/alerts/span-pass.js';
import { afterOffer, dueMessages, nextMessage } from '../../../modules/alerts/checks-state.js';
import { changeChecks, checksStopped, forgetChecksMessage, nobodyWaits, recordRuleSuccess } from '../../../modules/alerts/rule-health.js';
import type { AlertChecksNotificationData } from '../../../modules/alerts/types.js';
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

const MINUTE = Math.floor(NOW.getTime() / 60_000);
/** The last `n` minutes, or `n` minutes that ended `before` minutes ago. */
const blind = (n: number, before = 0): Array<[number, number]> => [[MINUTE - before - n, MINUTE - before - 1]];

type Checks = {
  failingSince?: string;
  okSince?: string;
  blind?: Array<[number, number]>;
  told?: boolean;
  toldAt?: string;
  tells?: number;
  paged?: boolean;
  sending?: { kind: string; at: string; refused?: boolean };
};
const failingFor = (minutes: number, o: Checks = {}): Checks => ({ failingSince: ago(minutes), blind: blind(minutes), ...o });
const rule = (id: string, checks: Checks, o: { last_error?: string | null; snoozed_until?: Date | null } = {}) => ({
  id,
  last_error: checks.failingSince ? 'The query failed.' : null,
  last_error_at: checks.failingSince ? new Date(ago(1)) : null,
  snoozed_until: null,
  metadata: { packId: 'x', checks },
  ...o,
});
/** The two halves of tellAboutChecks, to look between them. */
const claim = (organizationId: string, now: Date): Promise<AlertChecksNotificationData[]> =>
  changeChecks(organizationId, (rules) => {
    const { message, writes } = nextMessage(rules, now);
    return { result: message ? [message] : [], writes };
  });
const settle = (offered: AlertChecksNotificationData, taken: boolean, now: Date) =>
  changeChecks(offered.organization_id, (rules) => ({ result: undefined, writes: afterOffer(rules, offered, taken, now) }));
const due = (...rules: ReturnType<typeof rule>[]) => {
  const { failing, recovered } = dueMessages(rules, NOW);
  return { failing: failing.map((r) => r.id), recovered: recovered.map((r) => r.id) };
};

afterEach(() => {
  vi.restoreAllMocks();
  add.mockReset();
});

describe('which rules are due in a message', () => {
  it('a rule that was not checked for 15 of the last 60 minutes, in a row or not', () => {
    expect(due(rule('a', failingFor(15)), rule('b', failingFor(14))).failing).toEqual(['a']);
    const pieces = [...blind(8, 40), ...blind(7)];
    expect(due(rule('a', { failingSince: ago(7), blind: pieces })).failing).toEqual(['a']);
    expect(due(rule('a', { failingSince: ago(7), blind: [...blind(8, 60), ...blind(7)] })).failing).toEqual([]);
  });

  it('time spent waiting for a turn counts as well', () => {
    const waiting = { ...rule('a', { failingSince: ago(20), blind: blind(1, 19) }), last_error_at: new Date(ago(20)) };
    expect(due(waiting).failing).toEqual(['a']);
    waiting.last_error_at = new Date(ago(10));
    expect(due(waiting).failing).toEqual([]);
  });

  it('not while it is snoozed, nor just after an edit that has not been tried yet', () => {
    const later = new Date(NOW.getTime() + 60_000);
    expect(due(rule('a', failingFor(60), { snoozed_until: later })).failing).toEqual([]);
    expect(due(rule('a', failingFor(60), { last_error: null })).failing).toEqual([]);
  });

  it('the rules of the ten minutes after a message share the next one', () => {
    const told = rule('a', failingFor(60, { told: true, toldAt: ago(9) }));
    const late = [rule('b', failingFor(20)), rule('c', failingFor(40))];
    expect(due(told, ...late).failing).toEqual([]);
    told.metadata.checks.toldAt = ago(10);
    expect(due(told, ...late).failing).toEqual(['b', 'c']);
  });

  it('there is one message on its way at a time', () => {
    const onItsWay = rule('d', failingFor(20, { sending: { kind: 'checks_failing', at: ago(0.5) } }));
    expect(nextMessage([onItsWay, rule('b', failingFor(20))] as never, NOW).message).toBeNull();
  });

  it('a rule that failed and recovered is told again after an hour at the earliest', () => {
    expect(due(rule('a', failingFor(20, { toldAt: ago(59) }))).failing).toEqual([]);
    expect(due(rule('a', failingFor(20, { toldAt: ago(60) }))).failing).toEqual(['a']);
  });

  it('a clock that was moved back does not silence anything', () => {
    const later = new Date(NOW.getTime() + 5 * 60 * 60_000).toISOString();
    expect(due(rule('a', failingFor(20, { toldAt: later }))).failing).toEqual(['a']);
  });

  it('a rule works again after five minutes, longer when it already came back and failed again', () => {
    const works = (minutes: number, tells: number) => due(rule('a', { told: true, toldAt: ago(90), tells, okSince: ago(minutes) })).recovered;
    expect([works(4, 1), works(5, 1)]).toEqual([[], ['a']]);
    expect([works(19, 2), works(20, 2)]).toEqual([[], ['a']]);
    expect([works(59, 7), works(60, 7)]).toEqual([[], ['a']]);
  });

  it('rules that work again wait a while for the others of the message', () => {
    const still = rule('b', failingFor(60, { told: true, toldAt: ago(60) }));
    const works = (minutes: number) => rule('a', { told: true, toldAt: ago(60), tells: 1, okSince: ago(minutes) });
    expect(due(works(6), still).recovered).toEqual([]);
    expect(due(works(20), still).recovered).toEqual(['a']);
    expect(due(works(6)).recovered).toEqual(['a']);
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

  it('two workers offer a message once, and the other metadata of the rule stays', async () => {
    const { organization, rule: r } = await failingRule(failingFor(20), { state: 'firing' });
    const offered = (await Promise.all([claim(organization.id, NOW), claim(organization.id, NOW)])).flat();
    expect(offered).toHaveLength(1);
    expect(offered[0]).toMatchObject({
      kind: 'checks_failing',
      still_failing: 1,
      rules: [{ id: r.id, firing: true, since: ago(20), error: 'The query failed.' }],
    });
    // Told only once the queue has it.
    expect((await getRuleRow(r.id)).metadata).toMatchObject({ checks: { sending: { kind: 'checks_failing', at: NOW.toISOString() } } });
    expect((await getRuleRow(r.id)).metadata).not.toHaveProperty('checks.told');
    await settle(offered[0], true, NOW);
    expect((await getRuleRow(r.id)).metadata).toEqual({
      packId: 'x',
      checks: { ...failingFor(20), told: true, paged: true, toldAt: NOW.toISOString(), tells: 1 },
    });
  });

  const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
  const checksNow = async (id: string) => ((await getRuleRow(id)).metadata as { checks?: Checks })?.checks ?? {};

  it('a message taken after the rule works again is followed by "works again"', async () => {
    const { organization, rule: r } = await failingRule(failingFor(20), { last_error_at: new Date(ago(1)) });
    const [offered] = await claim(organization.id, NOW);
    await recordRuleSuccess(await getRuleRow(r.id), later(1));
    await settle(offered, true, later(1));
    expect(await checksNow(r.id)).toMatchObject({ told: true, okSince: later(1).toISOString() });
    expect((await claim(organization.id, later(6))).map((m) => m.kind)).toEqual(['checks_recovered']);
  });

  it('a message refused after the rule works again is dropped, and nothing follows', async () => {
    const { organization, rule: r } = await failingRule(failingFor(20), { last_error_at: new Date(ago(1)) });
    const [offered] = await claim(organization.id, NOW);
    await settle(offered, false, NOW);
    await recordRuleSuccess(await getRuleRow(r.id), later(1));
    expect(await claim(organization.id, later(2))).toEqual([]);
    expect(await checksNow(r.id)).not.toHaveProperty('sending');
    expect(await claim(organization.id, later(30))).toEqual([]);
  });

  it('a rule that fails again while "works again" is on its way is told again', async () => {
    const { organization, rule: r } = await failingRule({ told: true, toldAt: ago(70), tells: 1, okSince: ago(6) });
    const [offered] = await claim(organization.id, NOW);
    expect(offered.kind).toBe('checks_recovered');
    await setChecks(r.id, organization.id, { ...(await checksNow(r.id)), ...failingFor(20) }, { last_error_at: NOW });
    await settle(offered, true, NOW);
    expect((await claim(organization.id, later(1))).map((m) => m.kind)).toEqual(['checks_failing']);
  });

  it('a message whose worker went away is offered again, or counts as told when it is no longer true', async () => {
    const { organization, rule: r } = await failingRule(failingFor(20), { last_error_at: new Date(ago(1)) });
    const [first] = await claim(organization.id, NOW);
    const [again] = await claim(organization.id, later(1));
    expect(again).toMatchObject({ kind: 'checks_failing', at: first.at, offered_at: later(1).toISOString() });
    await recordRuleSuccess(await getRuleRow(r.id), later(2));
    expect(await claim(organization.id, later(3))).toEqual([]);
    expect((await claim(organization.id, later(9))).map((m) => m.kind)).toEqual(['checks_recovered']);
  });

  it('the incident stays open for a rule that only seems to work, and for one that is being told', async () => {
    const told = { told: true, toldAt: ago(40), tells: 1 };
    const { organization, rule: a } = await failingRule({ ...told, okSince: ago(30) });
    const project = (await getRuleRow(a.id)).project_id!;
    const another = async (name: string, checks: Checks) => {
      const r = await createTestAlertRule({ organizationId: organization.id, projectId: project, name });
      await setChecks(r.id, organization.id, checks, checks.failingSince ? { last_error_at: new Date(ago(1)) } : {});
      return r;
    };
    // Two good checks after hours of failures.
    const flapping = await another('flaps', { ...told, okSince: ago(1) });
    expect(await claim(organization.id, NOW)).toMatchObject([
      { kind: 'checks_recovered', still_failing: 1, rules: [{ id: a.id }] },
    ]);
    // It is switched off while the message about another rule is on its way.
    await another('being told', failingFor(20, { sending: { kind: 'checks_failing', at: NOW.toISOString() } }));
    expect(await checksStopped(await getRuleRow(flapping.id), NOW)).toBeNull();
    expect(await nobodyWaits(organization.id)).toBe(false);
  });

  it('a rule that fails again after a refused "works again" is still told, and nobody hears it twice', async () => {
    const { organization, rule: r } = await failingRule({
      ...failingFor(20), told: true, paged: true, toldAt: ago(30), tells: 1, sending: { kind: 'checks_recovered', at: ago(5), refused: true },
    }, { last_error_at: new Date(ago(1)) });
    expect(await claim(organization.id, NOW)).toEqual([]);
    expect(await checksNow(r.id)).not.toHaveProperty('sending');
    await recordRuleSuccess(await getRuleRow(r.id), later(1));
    expect((await claim(organization.id, later(6))).map((m) => m.kind)).toEqual(['checks_recovered']);
  });

  it('a message people may have is not forgotten when the queue refuses to take it again', async () => {
    const { organization, rule: r } = await failingRule(failingFor(20), { last_error_at: new Date(ago(1)) });
    // Taken, but the worker went away before it knew.
    await claim(organization.id, NOW);
    const [again] = await claim(organization.id, later(1));
    await settle(again, false, later(1));
    await recordRuleSuccess(await getRuleRow(r.id), later(2));
    expect(await claim(organization.id, later(3))).toEqual([]);
    expect((await claim(organization.id, later(9))).map((m) => m.kind)).toEqual(['checks_recovered']);
  });

  it('a "works again" that is offered twice does not count as the one that closed the incident', async () => {
    const { organization, rule: r } = await failingRule({ told: true, paged: true, toldAt: ago(40), tells: 1, okSince: ago(30) });
    const other = await createTestAlertRule({ organizationId: organization.id, projectId: (await getRuleRow(r.id)).project_id!, name: 'Other' });
    await setChecks(other.id, organization.id, failingFor(40, { told: true, paged: true, toldAt: ago(40), tells: 1 }), { last_error_at: new Date(ago(1)) });
    // The queue took it, for a rule while another one fails, and the worker went away.
    expect((await claim(organization.id, NOW))[0]).toMatchObject({ kind: 'checks_recovered', still_failing: 1 });
    await alertsService.updateAlertRule(other.id, organization.id, { enabled: false });
    const [again] = await claim(organization.id, later(1));
    expect(again).toMatchObject({ kind: 'checks_recovered', at: NOW.toISOString(), still_failing: 0 });
    // To the queue this is the message it had before.
    await settle(again, true, later(1));
    expect((await claim(organization.id, later(2)))[0]).toMatchObject({ kind: 'checks_stopped', still_failing: 0 });
  });

  it('an incident whose last failing message was dropped is closed when the rule works', async () => {
    const { organization, rule: r } = await failingRule(failingFor(20), { last_error_at: new Date(ago(1)) });
    const [offered] = await claim(organization.id, NOW);
    await settle(offered, true, NOW);
    await forgetChecksMessage(offered);
    await recordRuleSuccess(await getRuleRow(r.id), later(1));
    const [closing] = await claim(organization.id, later(2));
    expect(closing).toMatchObject({ kind: 'checks_stopped', still_failing: 0, rules: [{ id: r.id }] });
    // Offered until the queue has it, then never again.
    await settle(closing, false, later(2));
    const [again] = await claim(organization.id, later(3));
    expect(again.kind).toBe('checks_stopped');
    await settle(again, true, later(3));
    expect(await claim(organization.id, later(4))).toEqual([]);
  });

  it('a message dropped as too old is told anew when it is still true', async () => {
    const { organization } = await failingRule(failingFor(60), { last_error_at: new Date(ago(1)) });
    const [offered] = await claim(organization.id, NOW);
    await settle(offered, true, NOW);
    expect(await claim(organization.id, later(5))).toEqual([]);
    await forgetChecksMessage(offered);
    expect((await claim(organization.id, later(5))).map((m) => m.kind)).toEqual(['checks_failing']);
  });

  it('nor does one dropped before the pass noted that it was taken', async () => {
    const { organization, rule: r } = await failingRule(failingFor(60), { last_error_at: new Date(ago(1)) });
    const [offered] = await claim(organization.id, NOW);
    await forgetChecksMessage(offered);
    await settle(offered, true, NOW);
    expect(await checksNow(r.id)).not.toHaveProperty('told');
    expect((await claim(organization.id, later(1))).map((m) => m.kind)).toEqual(['checks_failing']);
  });

  it('a success of a rule that was edited meanwhile says nothing about the new query', async () => {
    const { organization, rule: r } = await failingRule(failingFor(60, { told: true, toldAt: ago(40) }), { last_error_at: new Date(ago(1)) });
    const read = await getRuleRow(r.id);
    await alertsService.updateAlertRule(r.id, organization.id, { query: 'edited' });
    await recordRuleSuccess(read, NOW);
    expect((await getRuleRow(r.id)).metadata).toMatchObject({ checks: { told: true, failingSince: ago(60) } });
    await recordRuleSuccess(await getRuleRow(r.id), NOW);
    expect((await getRuleRow(r.id)).metadata).toMatchObject({ checks: { told: true, okSince: NOW.toISOString() } });
  });

  it('reads only the rules of its organization', async () => {
    await failingRule(failingFor(20));
    const other = await createTestContext();
    expect(await claim(other.organization.id, NOW)).toEqual([]);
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
    expect(logAlertConcurrency(5, 20)).toBe(4);
    expect(logAlertConcurrency(16, 20)).toBe(4);
    expect(logAlertConcurrency(3, 20)).toBe(3);
    expect(logAlertConcurrency(5, 5)).toBe(2);
    // With both passes at full strength, their locks and the message being written.
    const used = logAlertConcurrency(16, 20) * RULE_CONNECTIONS + 2 + spanAlertConcurrency(16, 20) * RULE_CONNECTIONS + 1;
    expect(used).toBe(17);
  });

  it('a baseline whose first hour fails starts no further query, and none goes on behind it', async () => {
    const { organization, project } = await createTestContext();
    const created = await createTestAlertRule({
      organizationId: organization.id, projectId: project.id, name: 'p95', alertType: 'rate_of_change', baselineType: 'percentile_p95',
      deviationMultiplier: 2, minBaselineValue: 1, sustainedMinutes: 5,
    });
    await db
      .updateTable('alert_rules')
      .set({ metadata_filters: JSON.stringify([{ key: 'env', op: 'equals', value: 'prod' }]) as never })
      .where('id', '=', created.id)
      .where('organization_id', '=', organization.id)
      .execute();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    vi.spyOn(reservoir, 'count').mockImplementation(async () => {
      const call = ++calls;
      await new Promise((r) => setTimeout(r, 10));
      if (call === 1) throw new QueryTimeoutError(30_000);
      return { count: 1 };
    });
    await alertsService.checkAlertRules({ now: NOW });
    await new Promise((r) => setTimeout(r, 200));
    expect(calls).toBeLessThanOrEqual(2);
    expect((await getRuleRow(created.id)).consecutive_timeouts).toBe(1);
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
