import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { SigmaRuleState } from '@logtide/shared';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { SigmaSyncService } from '../../../modules/sigma/sync-service.js';
import { countRunningRules, setRuleState } from '../../../modules/sigma/rule-state.js';
import { SUPPORT_VERSION } from '../../../modules/sigma/support-check.js';
import { recheckRuleBatch } from '../../../modules/sigma/support-recheck.js';
import { duplicateAsCustom } from '../../../modules/sigma/override-service.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { capabilities } from '../../../capabilities/facade.js';
import { getCapabilityUsage } from '../../../modules/metering/capability-usage.js';
import { createTestAlertRule, createTestContext, createTestSigmaRule } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

vi.mock('../../../modules/sigma/github-client.js', async (orig) => ({
  ...((await orig()) as object),
  sigmahqClient: { getLatestCommit: vi.fn(async () => commit.value), fetchRule: vi.fn(async () => commit.yaml) },
}));
const commit = vi.hoisted(() => ({ value: 'c1', yaml: '' }));

const PLAIN = `title: Plain rule
id: 7a000000-0000-4000-8000-000000000011
logsource:
    product: linux
detection:
    selection:
        message|contains: 'suspicious'
    condition: selection
`;
const UNSUPPORTED = PLAIN.replace('condition: selection', 'condition: selection | count() > 5');

let app: FastifyInstance;
beforeAll(async () => {
  app = await build({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  commit.value = 'c1';
  commit.yaml = PLAIN;
});

async function setup() {
  const ctx = await createTestContext();
  const orgId = ctx.organization.id;
  const token = (await createTestSession(ctx.user.id)).token;
  const api = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  const actor = { organizationId: orgId, userId: ctx.user.id };
  return {
    ...ctx, orgId, api, actor,
    rule: async (state: SigmaRuleState = 'production', over: Parameters<typeof createTestSigmaRule>[0] = {}) => {
      const rule = await createTestSigmaRule({ organizationId: orgId, ...over });
      if (state !== 'production') await db.updateTable('sigma_rules').set({ state }).where('id', '=', rule.id).execute();
      return rule.id;
    },
    limit: async (value: number) => {
      await db
        .insertInto('organization_entitlements')
        .values({ organization_id: orgId, capability: 'sigma.max_active_rules', enabled: null, limit_value: value })
        .execute();
      capabilities.invalidate(orgId);
    },
  };
}
const row = (id: string) => db.selectFrom('sigma_rules').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const stateOf = async (id: string) => (await row(id)).state;
const alertOn = async (id: string) =>
  (await db.selectFrom('alert_rules').select('enabled').where('id', '=', id).executeTakeFirstOrThrow()).enabled;

describe('state and enabled in the database', () => {
  it('a rule written with only enabled gets the state it means', async () => {
    const s = await setup();
    const id = await s.rule();
    expect(await row(id)).toMatchObject({ enabled: true, state: 'production' });
    await db.updateTable('sigma_rules').set({ enabled: false }).where('id', '=', id).execute();
    expect(await row(id)).toMatchObject({ enabled: false, state: 'off' });
    await db.updateTable('sigma_rules').set({ enabled: true }).where('id', '=', id).execute();
    expect(await row(id)).toMatchObject({ enabled: true, state: 'production' });
  });

  it('enabled is true only in production, whatever else is written', async () => {
    const s = await setup();
    const id = await s.rule();
    for (const state of ['draft', 'test', 'off', 'production'] as const) {
      await db.updateTable('sigma_rules').set({ state }).where('id', '=', id).execute();
      expect((await row(id)).enabled).toBe(state === 'production');
    }
    await db.updateTable('sigma_rules').set({ state: 'test', enabled: true }).where('id', '=', id).execute();
    expect(await row(id)).toMatchObject({ enabled: false, state: 'test' });
    // Anything else on a rule in test leaves it there.
    await db.updateTable('sigma_rules').set({ title: 'Renamed', level: 'low' }).where('id', '=', id).execute();
    expect(await stateOf(id)).toBe('test');
  });
});

describe('who runs', () => {
  it('the engine loads production and test, and says which is which', async () => {
    const s = await setup();
    const ids = Object.fromEntries(
      await Promise.all(
        (['draft', 'test', 'production', 'off'] as const).map(async (state) => [state, await s.rule(state)] as const)
      )
    );
    const loaded = await SigmaDetectionEngine.loadActiveRules(s.orgId);
    expect(loaded.map((r) => [r.id, r.test === true]).sort()).toEqual(
      [[ids.test, true], [ids.production, false]].sort()
    );
  });

  it('test and production count towards the plan, in the check and in the usage shown', async () => {
    const s = await setup();
    for (const state of ['draft', 'test', 'production', 'off'] as const) await s.rule(state);
    expect(await countRunningRules(s.orgId)).toBe(2);
    const usage = await getCapabilityUsage(s.orgId);
    expect(usage.find((u) => u.capability === 'sigma.max_active_rules')?.current).toBe(2);
  });

  it('the support check switches off a rule in test too, and leaves a draft alone', async () => {
    const s = await setup();
    const detection = { selection: { 'message|contains': 'x' }, condition: 'selection | count() > 5' };
    const test = await s.rule('test', { detection });
    const draft = await s.rule('draft', { detection });
    // One the engine never ran: it does not go on as before.
    await db.updateTable('sigma_rules').set({ conversion_status: 'failed' }).where('id', 'in', [test, draft]).execute();
    const counting = await s.rule('test', { detection });
    while ((await recheckRuleBatch()) > 0);
    expect(await row(test)).toMatchObject({ state: 'off', support_notice: 'disabled' });
    expect(await row(draft)).toMatchObject({ state: 'draft', support_notice: null });
    expect(await row(counting)).toMatchObject({ state: 'test', support_notice: 'ignores_count' });
    // Kept running although not supported: it can go to production and back.
    expect((await setRuleState([counting], 'production', s.actor)).changed).toHaveLength(1);
  });
});

describe('setRuleState', () => {
  it('records who and when, and does nothing for a rule already there', async () => {
    const s = await setup();
    const id = await s.rule();
    const first = await setRuleState([id, id], 'test', s.actor);
    expect(first.changed).toEqual([expect.objectContaining({ id, from: 'production', to: 'test' })]);
    const moved = await row(id);
    expect(moved.state_changed_by).toBe(s.user.id);
    expect((await setRuleState([id], 'test', s.actor)).changed).toEqual([]);
    expect((await row(id)).state_changed_at).toEqual(moved.state_changed_at);
  });

  it('counts only the rules that start to run, all or nothing', async () => {
    const s = await setup();
    const running = await s.rule('test');
    const a = await s.rule('off');
    const b = await s.rule('draft');
    await s.limit(2);
    await expect(setRuleState([a, b], 'test', s.actor)).rejects.toMatchObject({ code: expect.any(String) });
    expect([await stateOf(a), await stateOf(b)]).toEqual(['off', 'draft']);
    // From test to production no rule is added.
    await setRuleState([running], 'production', s.actor);
    await setRuleState([a], 'test', s.actor);
    await setRuleState([running], 'test', s.actor);
    expect(await countRunningRules(s.orgId)).toBe(2);
  });

  it('two requests at once cannot pass the limit together', async () => {
    const s = await setup();
    const ids = await Promise.all(Array.from({ length: 4 }, () => s.rule('off')));
    await s.limit(2);
    const results = await Promise.allSettled(ids.map((id) => setRuleState([id], 'test', s.actor)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(await countRunningRules(s.orgId)).toBe(2);
  });

  it('a rule that is not supported stays draft or off', async () => {
    const s = await setup();
    const detection = { selection: { 'message|contains': 'x' }, condition: 'selection | count() > 5' };
    const id = await s.rule('off', { detection });
    await db.updateTable('sigma_rules').set({ support_version: SUPPORT_VERSION }).where('id', '=', id).execute();
    for (const state of ['test', 'production'] as const) {
      const result = await setRuleState([id], state, s.actor);
      expect(result.changed).toEqual([]);
      expect(result.unsupported[0]).toMatchObject({ id, problems: [{ code: 'aggregation' }] });
    }
    expect((await setRuleState([id], 'draft', s.actor)).changed).toHaveLength(1);
  });

  it('never touches a rule of another organization', async () => {
    const s = await setup();
    const other = await setup();
    const theirs = await other.rule();
    expect(await setRuleState([theirs], 'off', s.actor)).toEqual({ found: [], changed: [], unsupported: [] });
    expect(await stateOf(theirs)).toBe('production');
  });
});

describe('linked alert rule', () => {
  async function linked(state: SigmaRuleState, alertEnabled = true) {
    const s = await setup();
    const alert = await createTestAlertRule({ organizationId: s.orgId, enabled: alertEnabled });
    const id = await s.rule(state);
    await db.updateTable('sigma_rules').set({ alert_rule_id: alert.id }).where('id', '=', id).execute();
    return { ...s, id, alertId: alert.id };
  }

  it('is paused when the rule leaves production and resumes when it comes back', async () => {
    const s = await linked('production');
    await setRuleState([s.id], 'test', s.actor);
    expect(await alertOn(s.alertId)).toBe(false);
    const detail = (await s.api('GET', `/api/v1/sigma/rules/${s.id}?organizationId=${s.orgId}`)).json().rule;
    expect(detail.linkedAlert).toMatchObject({ id: s.alertId, enabled: false, pausedByState: true });

    await setRuleState([s.id], 'off', s.actor);
    expect(await alertOn(s.alertId)).toBe(false);
    await setRuleState([s.id], 'production', s.actor);
    expect(await alertOn(s.alertId)).toBe(true);
    expect((await row(s.id)).linked_alert_paused).toBe(false);
  });

  it('stays off when it was off before', async () => {
    const s = await linked('production', false);
    await setRuleState([s.id], 'off', s.actor);
    await setRuleState([s.id], 'production', s.actor);
    expect(await alertOn(s.alertId)).toBe(false);
  });

  it('the state and the alerts change together or not at all, and asking again works', async () => {
    const s = await linked('production');
    const second = await createTestAlertRule({ organizationId: s.orgId });
    const other = await s.rule('production');
    await db.updateTable('sigma_rules').set({ alert_rule_id: second.id }).where('id', '=', other).execute();
    const ids = [s.id, other];
    const alerts = async () => [await alertOn(s.alertId), await alertOn(second.id)];
    const states = async () => [await stateOf(s.id), await stateOf(other)];
    const real = alertsService.switchWithin.bind(alertsService);
    /** The second alert of the change cannot be written. */
    const failSecond = () => {
      let calls = 0;
      return vi.spyOn(alertsService, 'switchWithin').mockImplementation(async (...args) => {
        if (++calls === 2) throw new Error('database away');
        return real(...args);
      });
    };

    let broken = failSecond();
    await expect(setRuleState(ids, 'test', s.actor)).rejects.toThrow('database away');
    broken.mockRestore();
    expect([await states(), await alerts()]).toEqual([['production', 'production'], [true, true]]);
    expect((await setRuleState(ids, 'test', s.actor)).changed).toHaveLength(2);
    expect([await states(), await alerts()]).toEqual([['test', 'test'], [false, false]]);

    broken = failSecond();
    await expect(setRuleState(ids, 'production', s.actor)).rejects.toThrow('database away');
    broken.mockRestore();
    expect([await states(), await alerts()]).toEqual([['test', 'test'], [false, false]]);
    await setRuleState(ids, 'production', s.actor);
    expect([await states(), await alerts()]).toEqual([['production', 'production'], [true, true]]);
  });

  it('is put right when the rule already has the state', async () => {
    const s = await linked('production');
    await setRuleState([s.id], 'test', s.actor);
    await db.updateTable('alert_rules').set({ enabled: true }).where('id', '=', s.alertId).execute();
    expect((await setRuleState([s.id], 'test', s.actor)).changed).toEqual([]);
    expect(await alertOn(s.alertId)).toBe(false);

    await db.updateTable('sigma_rules').set({ state: 'production' }).where('id', '=', s.id).execute();
    expect((await setRuleState([s.id], 'production', s.actor)).changed).toEqual([]);
    expect(await alertOn(s.alertId)).toBe(true);
    expect((await row(s.id)).linked_alert_paused).toBe(false);
  });

  it('two people at once leave the rule and its alert saying the same', async () => {
    const s = await linked('production');
    for (let i = 0; i < 10; i++) {
      await Promise.all([setRuleState([s.id], 'test', s.actor), setRuleState([s.id], 'production', s.actor)]);
      expect(await alertOn(s.alertId)).toBe((await stateOf(s.id)) === 'production');
    }
  });

  it('a firing alert is closed with its incident, and a close that fails undoes nothing', async () => {
    const s = await linked('production');
    const fire = async () => {
      await db.updateTable('alert_rules').set({ state: 'firing', last_triggered_at: new Date() }).where('id', '=', s.alertId).execute();
      return (
        await db
          .insertInto('incidents')
          .values({ organization_id: s.orgId, title: 'Linked', severity: 'high', source: 'alert', alert_rule_id: s.alertId, status: 'open' } as never)
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    };
    const statusOf = async (id: string) =>
      (await db.selectFrom('incidents').select('status').where('id', '=', id).executeTakeFirstOrThrow()).status;
    const first = await fire();
    await setRuleState([s.id], 'test', s.actor);
    expect(await statusOf(first)).toBe('resolved');

    await setRuleState([s.id], 'production', s.actor);
    await fire();
    const close = vi.spyOn(alertsService, 'closeStopped').mockRejectedValueOnce(new Error('queue away'));
    expect((await setRuleState([s.id], 'off', s.actor)).changed).toHaveLength(1);
    close.mockRestore();
    expect([await stateOf(s.id), await alertOn(s.alertId)]).toEqual(['off', false]);
  });

  it('of a rule that was off at the upgrade keeps running', async () => {
    const s = await linked('off');
    expect(await alertOn(s.alertId)).toBe(true);
    await setRuleState([s.id], 'draft', s.actor);
    expect(await alertOn(s.alertId)).toBe(true);
  });

  it('of such a rule is paused when somebody asks for off, though it is off already', async () => {
    const s = await linked('off');
    expect((await s.api('PATCH', `/api/v1/sigma/rules/${s.id}`, { organizationId: s.orgId, state: 'off' })).statusCode).toBe(200);
    expect([await stateOf(s.id), await alertOn(s.alertId)]).toEqual(['off', false]);
    await setRuleState([s.id], 'production', s.actor);
    expect(await alertOn(s.alertId)).toBe(true);
  });

  it('of such a rule stays on when a synchronization asks for off, one it paused is still put right', async () => {
    const [off, on] = [await linked('off'), await linked('production')];
    await setRuleState([off.id], 'off', off.actor, { automatic: true });
    expect(await alertOn(off.alertId)).toBe(true);
    await setRuleState([on.id], 'off', on.actor, { automatic: true });
    expect([await stateOf(on.id), await alertOn(on.alertId)]).toEqual(['off', false]);
  });

  it('an edit the engine cannot run is saved with the rule and its alert off, or not at all', async () => {
    const s = await linked('production');
    const edit = () => s.api('PATCH', `/api/v1/sigma/rules/${s.id}`, { organizationId: s.orgId, yaml: UNSUPPORTED });
    const before = await row(s.id);
    const broken = vi.spyOn(alertsService, 'switchWithin').mockRejectedValueOnce(new Error('database away'));
    expect((await edit()).statusCode).toBe(500);
    broken.mockRestore();
    expect(await row(s.id)).toMatchObject({ state: 'production', conversion_status: before.conversion_status, raw_yaml: before.raw_yaml });
    expect(await alertOn(s.alertId)).toBe(true);
    expect((await edit()).statusCode).toBe(200);
    expect([await stateOf(s.id), await alertOn(s.alertId)]).toEqual(['off', false]);
  });
});

describe('API', () => {
  it('an older client reads and writes enabled', async () => {
    const s = await setup();
    const id = await s.rule('test');
    const url = `/api/v1/sigma/rules/${id}`;
    const read = async () => (await s.api('GET', `${url}?organizationId=${s.orgId}`)).json().rule;
    expect(await read()).toMatchObject({ enabled: false, state: 'test' });

    expect((await s.api('PATCH', url, { organizationId: s.orgId, enabled: true })).json().rule).toMatchObject({
      enabled: true, state: 'production',
    });
    await s.api('PATCH', url, { organizationId: s.orgId, state: 'test' });
    expect(await read()).toMatchObject({ enabled: false, state: 'test' });
    // Writing back what it read turns the rule off: that is what the switch says.
    await s.api('PATCH', url, { organizationId: s.orgId, enabled: false });
    expect(await read()).toMatchObject({ enabled: false, state: 'off' });

    const both = await s.api('PATCH', url, { organizationId: s.orgId, enabled: true, state: 'test' });
    expect(both.statusCode).toBe(400);
    expect((await s.api('PATCH', url, { organizationId: s.orgId, state: 'paused' })).statusCode).toBe(400);
  });

  it('the audit log says when a rule stops notifying', async () => {
    const s = await setup();
    const id = await s.rule();
    const url = `/api/v1/sigma/rules/${id}`;
    await s.api('PATCH', url, { organizationId: s.orgId, state: 'test' });
    await s.api('PATCH', url, { organizationId: s.orgId, state: 'draft' });
    await s.api('PATCH', url, { organizationId: s.orgId, state: 'production' });
    const rows = await db
      .selectFrom('audit_log')
      .select(['action', 'metadata'])
      .where('organization_id', '=', s.orgId)
      .orderBy('time')
      .execute();
    expect(rows.map((r) => [r.action, (r.metadata as any).from, (r.metadata as any).state])).toEqual([
      ['rule.disabled', 'production', 'test'],
      ['rule.updated', 'test', 'draft'],
      ['rule.enabled', 'draft', 'production'],
    ]);
  });

  it('bulk moves many rules, filters by state', async () => {
    const s = await setup();
    const ids = [await s.rule('off'), await s.rule('test'), await s.rule('draft')];
    const bulk = (payload: object) => s.api('POST', '/api/v1/sigma/rules/bulk', { organizationId: s.orgId, ids, ...payload });
    expect((await bulk({ action: 'set_state', state: 'test' })).json()).toEqual({ affected: 2 });
    expect((await bulk({ action: 'set_state' })).statusCode).toBe(400);
    expect((await bulk({ action: 'enable', state: 'test' })).statusCode).toBe(400);
    const list = (query: string) => s.api('GET', `/api/v1/sigma/rules?organizationId=${s.orgId}${query}`);
    expect((await list('&state=test,production')).json().total).toBe(3);
    expect((await list('&enabled=true')).json().total).toBe(0);
    // An older client enables rules that are in test.
    expect((await bulk({ action: 'enable' })).json()).toEqual({ affected: 3 });
    expect((await list('&state=production')).json().total).toBe(3);
  });

  it('import starts in production unless told otherwise, and a draft does not count', async () => {
    const s = await setup();
    await s.limit(1);
    const imported = (body: object) => s.api('POST', '/api/v1/sigma/import', { organizationId: s.orgId, yaml: PLAIN, ...body });
    expect((await imported({})).json().sigmaRule).toMatchObject({ state: 'production', enabled: true });
    expect((await imported({ state: 'test' })).statusCode).toBe(403);
    expect((await imported({ state: 'draft' })).json().sigmaRule).toMatchObject({ state: 'draft', enabled: false });
    expect((await imported({ state: 'draft', yaml: UNSUPPORTED })).json().sigmaRule).toMatchObject({ state: 'draft' });
  });

  it('an edit the engine cannot run switches a running rule off, not a draft', async () => {
    const s = await setup();
    for (const [state, after] of [['test', 'off'], ['production', 'off'], ['draft', 'draft']] as const) {
      const id = await s.rule(state);
      const res = await s.api('PATCH', `/api/v1/sigma/rules/${id}`, { organizationId: s.orgId, yaml: UNSUPPORTED });
      expect(res.statusCode).toBe(200);
      expect(await stateOf(id)).toBe(after);
    }
  });

  it('a copy is a draft', async () => {
    const s = await setup();
    const id = await s.rule();
    expect(await stateOf(await duplicateAsCustom(id, s.orgId))).toBe('draft');
  });
});

describe('synchronization', () => {
  const sync = (organizationId: string, over: object = {}) =>
    new SigmaSyncService().syncFromSigmaHQ({
      organizationId, selection: { rules: ['rules/linux/plain.yml'] }, autoCreateAlerts: false, ...over,
    });
  const synced = (orgId: string) =>
    db.selectFrom('sigma_rules').selectAll().where('organization_id', '=', orgId).executeTakeFirstOrThrow();

  it('adds rules in test, or in the state asked for', async () => {
    const s = await setup();
    await sync(s.orgId);
    expect(await synced(s.orgId)).toMatchObject({ state: 'test', enabled: false });
    const other = await setup();
    await sync(other.orgId, { initialState: 'production' });
    expect(await synced(other.orgId)).toMatchObject({ state: 'production', enabled: true });
  });

  it('keeps the state of the rules it updates', async () => {
    const s = await setup();
    await sync(s.orgId);
    const { id } = await synced(s.orgId);
    for (const state of ['production', 'draft', 'off', 'test'] as const) {
      await setRuleState([id], state, s.actor);
      commit.value = `c-${state}`;
      commit.yaml = PLAIN.replace('suspicious', state);
      await sync(s.orgId);
      expect(await synced(s.orgId)).toMatchObject({ state, sigmahq_commit: `c-${state}` });
    }
  });

  it('an alert rule it creates follows the state', async () => {
    const s = await setup();
    await sync(s.orgId, { autoCreateAlerts: true });
    const rule = await synced(s.orgId);
    expect(rule.alert_rule_id).not.toBeNull();
    expect(await alertOn(rule.alert_rule_id!)).toBe(false);
    await setRuleState([rule.id], 'production', s.actor);
    expect(await alertOn(rule.alert_rule_id!)).toBe(true);
  });

  it('new rules in draft need no room in the plan, in test they do', async () => {
    const s = await setup();
    await s.limit(0);
    await expect(sync(s.orgId)).rejects.toMatchObject({ code: expect.any(String) });
    await sync(s.orgId, { initialState: 'draft' });
    expect(await stateOf((await synced(s.orgId)).id)).toBe('draft');
  });
});

describe('migration 108 on the rules of an earlier version', () => {
  it('enabled becomes production, disabled becomes off, nothing else changes', async () => {
    const s = await setup();
    const on = await s.rule();
    const off = await s.rule('off');
    const alert = await createTestAlertRule({ organizationId: s.orgId });
    await db.updateTable('sigma_rules').set({ alert_rule_id: alert.id }).where('id', '=', off).execute();
    // As the columns stand just after ADD COLUMN: the default everywhere.
    await sql`ALTER TABLE sigma_rules DISABLE TRIGGER sigma_rule_state_sync`.execute(db);
    try {
      await sql`UPDATE sigma_rules SET state = 'production' WHERE organization_id = ${s.orgId}`.execute(db);
      await sql`UPDATE sigma_rules SET state = 'off' WHERE enabled = FALSE AND state = 'production' AND organization_id = ${s.orgId}`.execute(db);
    } finally {
      await sql`ALTER TABLE sigma_rules ENABLE TRIGGER sigma_rule_state_sync`.execute(db);
    }
    expect(await row(on)).toMatchObject({ state: 'production', enabled: true });
    expect(await row(off)).toMatchObject({ state: 'off', enabled: false, linked_alert_paused: false });
    expect(await alertOn(alert.id)).toBe(true);
  });
});
