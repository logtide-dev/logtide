import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('../../../../queue/connection.js', async (orig) => ({
  ...((await orig()) as object),
  createQueue: vi.fn((name: string) => ({ add: (job: string, data: unknown) => add(name, job, data) })),
}));

import { db } from '../../../../database/index.js';
import { build } from '../../../../server.js';
import { SigmaDetectionEngine } from '../../../../modules/sigma/detection-engine.js';
import { duplicateAsCustom } from '../../../../modules/sigma/override-service.js';
import * as grouping from '../../../../modules/siem/grouping/group.js';
import { claimRuleNotice, releaseRuleNotice, urgentDetections } from '../../../../modules/siem/grouping/rule-notice.js';
import { processSigmaDetection } from '../../../../queue/jobs/sigma-detection.js';
import { createTestSession } from '../../../helpers/auth.js';
import { createTestProject } from '../../../helpers/factories.js';
import { MINUTE, quietConsole, setup, type Rule, type Setup } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await build({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  quietConsole();
  add.mockReset().mockResolvedValue({});
});
afterEach(() => vi.restoreAllMocks());

const T0 = new Date('2026-12-01T10:00:00.000Z');
const after = (ms: number) => new Date(T0.getTime() + ms);
const row = (id: string) => db.selectFrom('sigma_rules').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const synced = (id: string) =>
  db.updateTable('sigma_rules').set({ sigmahq_path: 'rules/x.yml' }).where('id', '=', id).execute();

describe('claimRuleNotice', () => {
  it('five minutes by default; what it holds is counted once and told with the next one', async () => {
    const s = await setup();
    const { id } = await s.rule('medium');
    const claim = (ms: number) => claimRuleNotice(s.orgId, id, after(ms));
    expect(await claim(0)).toEqual({ granted: true, held: 0 });
    for (const ms of [MINUTE, 2 * MINUTE, 5 * MINUTE - 1]) expect((await claim(ms)).granted).toBe(false);
    expect(Number((await row(id)).notices_held)).toBe(3);
    expect((await row(id)).last_notice_held_at).toEqual(after(5 * MINUTE - 1));
    // What is held does not start the time again.
    expect(await claim(5 * MINUTE)).toEqual({ granted: true, held: 3 });
    expect(Number((await row(id)).notices_held)).toBe(0);
  });

  it('workers at the same moment send one and count the rest', async () => {
    const s = await setup();
    const { id } = await s.rule('medium');
    const turns = await Promise.all(Array.from({ length: 6 }, () => claimRuleNotice(s.orgId, id, T0)));
    expect(turns.filter((t) => t.granted)).toHaveLength(1);
    expect(Number((await row(id)).notices_held)).toBe(5);
  });

  it('takes the time of the rule, and of the override over it; 0 holds nothing', async () => {
    const s = await setup();
    const { id } = await s.rule('medium');
    await db.updateTable('sigma_rules').set({ notice_cooldown_seconds: 60 }).where('id', '=', id).execute();
    await claimRuleNotice(s.orgId, id, T0);
    expect((await claimRuleNotice(s.orgId, id, after(59_000))).granted).toBe(false);
    expect((await claimRuleNotice(s.orgId, id, after(60_000))).granted).toBe(true);

    await db
      .insertInto('sigma_rule_overrides')
      .values({ sigma_rule_id: id, organization_id: s.orgId, notice_cooldown_seconds: 3600 })
      .execute();
    expect((await claimRuleNotice(s.orgId, id, after(30 * MINUTE))).granted).toBe(false);
    await db.updateTable('sigma_rule_overrides').set({ notice_cooldown_seconds: 0 }).where('sigma_rule_id', '=', id).execute();
    expect(await claimRuleNotice(s.orgId, id, after(30 * MINUTE))).toEqual({ granted: true, held: 1 });
  });

  it('0 holds nothing, also when the clock of the other worker is ahead', async () => {
    const s = await setup();
    const { id } = await s.rule('medium');
    await db.updateTable('sigma_rules').set({ notice_cooldown_seconds: 0 }).where('id', '=', id).execute();
    await claimRuleNotice(s.orgId, id, after(500));
    expect(await claimRuleNotice(s.orgId, id, T0)).toEqual({ granted: true, held: 0 });
  });

  it('a notice that could not be queued gives back the turn and the count', async () => {
    const s = await setup();
    const { id } = await s.rule('medium');
    await claimRuleNotice(s.orgId, id, T0);
    await claimRuleNotice(s.orgId, id, after(MINUTE));
    const turn = await claimRuleNotice(s.orgId, id, after(6 * MINUTE));
    await releaseRuleNotice(s.orgId, id, after(6 * MINUTE), turn);
    expect(await claimRuleNotice(s.orgId, id, after(6 * MINUTE + 1))).toEqual({ granted: true, held: 1 });
  });

  it('never moves the rule of another organization', async () => {
    const s = await setup();
    const other = await setup();
    const { id } = await s.rule('medium');
    expect(await claimRuleNotice(other.orgId, id, T0, { always: true })).toEqual({ granted: false, held: 0 });
    expect(await row(id)).toMatchObject({ last_notified_at: null, last_notice_held_at: null });
  });
});

describe('the Sigma job', () => {
  async function run(s: Setup, rule: Rule, ip: string) {
    vi.spyOn(SigmaDetectionEngine, 'evaluateBatch').mockResolvedValueOnce(
      new Map([[0, { matched: true, matchedRules: [{ sigmaRuleId: rule.id, ruleTitle: rule.title!, ruleLevel: rule.level!, matchedAt: new Date() }] }]])
    );
    await processSigmaDetection({
      data: {
        logs: [{ id: crypto.randomUUID(), message: 'x', level: 'error', service: 'api', metadata: { client_ip: ip }, time: new Date() }],
        organizationId: s.orgId, projectId: s.projectId,
      },
    });
  }
  const notices = () => add.mock.calls.filter(([queue]) => queue === 'alert-notifications').map(([, , data]) => data as any);
  const ownChannel = async (s: Setup, rule: Rule) => {
    const channel = await db
      .insertInto('notification_channels')
      .values({ organization_id: s.orgId, name: `own ${rule.id}`, type: 'email', enabled: true, config: JSON.stringify({ recipients: ['a@example.com'] }) as never })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('sigma_rule_channels').values({ sigma_rule_id: rule.id, channel_id: channel.id }).execute();
  };

  it('the next notice carries what was held back', async () => {
    const s = await setup();
    const rule = await s.rule('medium');
    await ownChannel(s, rule);
    for (let i = 0; i < 3; i++) await run(s, rule, '203.0.113.1');
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).not.toHaveProperty('held_notices');
    await db.updateTable('sigma_rules').set({ last_notified_at: new Date(Date.now() - 6 * MINUTE) }).where('id', '=', rule.id).execute();
    await run(s, rule, '203.0.113.1');
    expect(notices()[1]).toMatchObject({ held_notices: 2 });
  });

  it('a new critical incident is told whatever the cooldown, its next detections are not', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    await ownChannel(s, rule);
    await db.updateTable('sigma_rules').set({ notice_cooldown_seconds: 86_400 }).where('id', '=', rule.id).execute();
    await run(s, rule, '203.0.113.1');
    await run(s, rule, '203.0.113.1');
    expect(notices()).toHaveLength(1);
    await run(s, rule, '203.0.113.2');
    expect(notices()).toHaveLength(2);
    expect(notices()[1]).toMatchObject({ held_notices: 1 });
    expect(add.mock.calls.filter(([queue]) => queue === 'incident-notifications')).toHaveLength(2);
  });

  const dayLong = (rule: Rule) =>
    db.updateTable('sigma_rules').set({ notice_cooldown_seconds: 86_400 }).where('id', '=', rule.id).execute();
  const of = (rule: Rule) => notices().filter((n) => n.rule_id === rule.id);

  it('what raises an open incident is told whatever the cooldown, what follows is not', async () => {
    const s = await setup();
    const [high, critical] = [await s.rule('high'), await s.rule('critical')];
    await ownChannel(s, critical);
    await dayLong(critical);
    await run(s, critical, '203.0.113.9');
    for (let i = 0; i < 6; i++) await run(s, high, '203.0.113.7');
    const severities = async () =>
      (await db.selectFrom('incidents').select('severity').where('organization_id', '=', s.orgId).orderBy('created_at').execute()).map((i) => i.severity);
    expect(await severities()).toEqual(['critical', 'high']);
    await run(s, critical, '203.0.113.7');
    expect(await severities()).toEqual(['critical', 'critical']);
    expect(of(critical)).toHaveLength(2);
    await run(s, critical, '203.0.113.7');
    expect(of(critical)).toHaveLength(2);
    expect(Number((await row(critical.id)).notices_held)).toBe(1);
  });

  it('each critical rule tells once of an incident that another one made critical', async () => {
    const s = await setup();
    const [first, second] = [await s.rule('critical'), await s.rule('critical')];
    await ownChannel(s, second);
    await dayLong(second);
    await run(s, second, '203.0.113.9');
    await run(s, first, '203.0.113.7');
    await run(s, second, '203.0.113.7');
    expect(of(second)).toHaveLength(2);
    await run(s, second, '203.0.113.7');
    expect(of(second)).toHaveLength(2);
  });

  it('a critical detection that no incident tells about is always told, a lesser one is not', async () => {
    const s = await setup();
    for (const [level, told] of [['critical', 2], ['high', 1]] as const) {
      const rule = await s.rule(level);
      await ownChannel(s, rule);
      await dayLong(rule);
      await db.updateTable('sigma_rules').set({ category: 'reliability' } as never).where('id', '=', rule.id).execute();
      await run(s, rule, '203.0.113.1');
      await run(s, rule, '203.0.113.2');
      expect(of(rule)).toHaveLength(told);
    }
  });

  it('what is critical is told when the grouping fails', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    await ownChannel(s, rule);
    await dayLong(rule);
    await run(s, rule, '203.0.113.1');
    const broken = vi.spyOn(grouping, 'groupDetections').mockRejectedValueOnce(new Error('database away'));
    await run(s, rule, '203.0.113.1');
    expect(broken).toHaveBeenCalled();
    expect(of(rule)).toHaveLength(2);
  });

  it('another organization with the same incident or detection ids learns nothing', async () => {
    const [s, other] = [await setup(), await setup()];
    const rule = await s.rule('critical');
    await run(s, rule, '203.0.113.1');
    const found = await db.selectFrom('detection_events').select(['id', 'incident_id']).where('organization_id', '=', s.orgId).execute();
    const [ids, incidents] = [found.map((d) => d.id), found.map((d) => d.incident_id!)];
    expect((await urgentDetections(s.orgId, ids, incidents)).size).toBe(1);
    expect((await urgentDetections(other.orgId, ids, incidents)).size).toBe(0);
  });
});

describe('changing it', () => {
  async function api(s: Setup) {
    const headers = { authorization: `Bearer ${(await createTestSession(s.user.id)).token}` };
    const patch = (id: string, noticeCooldownSeconds: unknown, organizationId = s.orgId) =>
      app.inject({ method: 'PATCH', url: `/api/v1/sigma/rules/${id}`, headers, payload: { organizationId, noticeCooldownSeconds } });
    const put = (id: string, body: object) =>
      app.inject({ method: 'PUT', url: `/api/v1/sigma/rules/${id}/override`, headers, payload: { organizationId: s.orgId, ...body } });
    const detail = async (id: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/sigma/rules/${id}?organizationId=${s.orgId}`, headers })).json().rule;
    return { patch, put, detail };
  }
  const override = (id: string) =>
    db.selectFrom('sigma_rule_overrides').selectAll().where('sigma_rule_id', '=', id).executeTakeFirst();

  it('of a custom rule goes on the rule and shows with what was held', async () => {
    const s = await setup();
    const { id } = await s.rule('medium');
    const { patch, detail } = await api(s);
    expect((await detail(id)).notices).toEqual({ cooldownSeconds: null, held: 0, lastHeldAt: null, lastSentAt: null });
    expect((await patch(id, 900)).statusCode).toBe(200);
    expect(await override(id)).toBeUndefined();
    await claimRuleNotice(s.orgId, id, T0);
    await claimRuleNotice(s.orgId, id, after(MINUTE));
    expect((await detail(id)).notices).toEqual({
      cooldownSeconds: 900, held: 1, lastHeldAt: after(MINUTE).toISOString(), lastSentAt: T0.toISOString(),
    });
    await patch(id, null);
    expect((await detail(id)).notices.cooldownSeconds).toBeNull();
    for (const bad of [-1, 86_401, 1.5, '60']) expect((await patch(id, bad)).statusCode).toBe(400);
  });

  it('of a synced rule goes on its override and leaves the rest of it alone', async () => {
    const s = await setup();
    const { id } = await s.rule('medium');
    await synced(id);
    const { patch, put, detail } = await api(s);
    await patch(id, 3600);
    expect((await row(id)).notice_cooldown_seconds).toBeNull();
    expect((await detail(id)).notices.cooldownSeconds).toBe(3600);
    // A tuning saved by a page that does not know the field keeps it.
    await put(id, { notes: 'noisy' });
    expect(await override(id)).toMatchObject({ notes: 'noisy', notice_cooldown_seconds: 3600 });
    expect((await row(await duplicateAsCustom(id, s.orgId))).notice_cooldown_seconds).toBe(3600);
    await patch(id, null);
    expect(await override(id)).toMatchObject({ notes: 'noisy', notice_cooldown_seconds: null });
    await put(id, { notes: null });
    expect(await override(id)).toBeUndefined();
    await patch(id, 60);
    await patch(id, null);
    expect(await override(id)).toBeUndefined();
  });

  it('of a rule kept from a removed repository replaces the one left with its projects', async () => {
    const s = await setup();
    const { id } = await s.rule('medium');
    const second = await createTestProject({ organizationId: s.orgId });
    // Custom now, and tuned to two projects: that stays in the override.
    await db
      .insertInto('sigma_rule_overrides')
      .values({ sigma_rule_id: id, organization_id: s.orgId, project_ids: [s.projectId, second.id], notice_cooldown_seconds: 3600 })
      .execute();
    const { patch, detail } = await api(s);
    await patch(id, 60);
    expect((await detail(id)).notices.cooldownSeconds).toBe(60);
    expect((await override(id))!.project_ids).toHaveLength(2);
    await claimRuleNotice(s.orgId, id, T0);
    expect((await claimRuleNotice(s.orgId, id, after(MINUTE))).granted).toBe(true);
    await patch(id, null);
    expect((await detail(id)).notices.cooldownSeconds).toBeNull();
  });

  it('is for admins of the organization only', async () => {
    const s = await setup();
    const other = await setup();
    const { id } = await s.rule('medium');
    const { patch } = await api(other);
    expect((await patch(id, 60)).statusCode).toBe(404);
    expect((await patch(id, 60, s.orgId)).statusCode).toBe(403);
    await db.updateTable('organization_members').set({ role: 'member' }).where('organization_id', '=', s.orgId).where('user_id', '=', s.user.id).execute();
    expect((await (await api(s)).patch(id, 60)).statusCode).toBe(403);
    expect((await row(id)).notice_cooldown_seconds).toBeNull();
  });
});
