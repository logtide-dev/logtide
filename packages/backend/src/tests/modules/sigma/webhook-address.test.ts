import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const queueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock('../../../queue/connection.js', async (orig) => ({
  ...((await orig()) as object),
  createQueue: vi.fn(() => ({ add: queueAdd })),
}));

import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import { createTestContext, createTestSigmaRule } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';
import { createOrgMemberWithSession } from '../../helpers/roles.js';

const ADDRESS = 'https://hooks.example.com/services/T0/secret';
const YAML = 'title: Imported\nlogsource:\n  product: any\ndetection:\n  selection:\n    message|contains: boom\n  condition: selection\n';

describe('webhook addresses stored on rules', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => queueAdd.mockClear());

  async function setup() {
    const ctx = await createTestContext();
    const session = await createTestSession(ctx.user.id);
    const orgId = ctx.organization.id;
    const headers = { authorization: `Bearer ${session.token}` };
    const rule = async (title: string, columns: Record<string, unknown> = {}) => {
      const { id } = await createTestSigmaRule({
        organizationId: orgId, title, webhookUrl: ADDRESS, logsource: { product: 'any' },
        detection: { selection: { 'message|contains': 'boom' }, condition: 'selection' },
      });
      if (Object.keys(columns).length > 0) await db.updateTable('sigma_rules').set(columns).where('id', '=', id).execute();
      return id;
    };
    const convert = (id: string, body: object = {}, as = headers) =>
      app.inject({ method: 'POST', url: `/api/v1/sigma/rules/${id}/webhook-channel`, headers: as, payload: { organizationId: orgId, ...body } });
    const detail = async (id: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/sigma/rules/${id}?organizationId=${orgId}`, headers })).json().rule;
    const notified = async (id: string) => (await notificationChannelsService.getSigmaRuleChannels(id, orgId)).map((c) => c.id).sort();
    const channels = () => db.selectFrom('notification_channels').selectAll().where('organization_id', '=', orgId).execute();
    const email = async (name: string) =>
      (await notificationChannelsService.createChannel(orgId, { name, type: 'email', config: { recipients: [`${name}@example.com`] } })).id;
    return { ...ctx, orgId, headers, rule, convert, detail, notified, channels, email };
  }

  it('an import takes the rule, not the address, and says so', async () => {
    const s = await setup();
    for (const webhookUrl of [ADDRESS, 'not a url']) {
      const response = await app.inject({
        method: 'POST', url: '/api/v1/sigma/import', headers: s.headers, payload: { organizationId: s.orgId, yaml: YAML, webhookUrl },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().warnings).toContainEqual(expect.stringContaining('webhookUrl is ignored'));
    }
    const plain = await app.inject({ method: 'POST', url: '/api/v1/sigma/import', headers: s.headers, payload: { organizationId: s.orgId, yaml: YAML } });
    expect(JSON.stringify(plain.json().warnings)).not.toContain('webhookUrl');
    const stored = await db.selectFrom('sigma_rules').select('webhook_url').where('organization_id', '=', s.orgId).execute();
    expect(stored.map((r) => r.webhook_url)).toEqual([null, null, null]);
  });

  it('a stored address is shown, and neither called nor made a channel by itself', async () => {
    const s = await setup();
    const id = await s.rule('Old');
    await s.rule('Same');
    expect(await s.detail(id)).toMatchObject({ webhookUrl: ADDRESS, sameWebhookRules: 1 });
    await processSigmaDetection({
      data: { logs: [{ message: 'boom', level: 'error', service: 'api', time: new Date() }], organizationId: s.orgId, projectId: s.project.id },
    });
    // Whatever is queued, the address is in none of it.
    expect(JSON.stringify(queueAdd.mock.calls)).not.toContain('hooks.example.com');
    expect(await s.channels()).toEqual([]);
  });

  it('becomes a channel in one step, next to what the rule notifies now', async () => {
    const s = await setup();
    const id = await s.rule('Old');
    const other = await s.rule('Other');
    const own = await s.email('own');
    await db.insertInto('sigma_rule_channels').values({ sigma_rule_id: id, channel_id: own }).execute();

    const response = await s.convert(id);
    expect(response.statusCode).toBe(201);
    const { channel, rules, rule } = response.json();
    expect({ rules, webhookUrl: rule.webhookUrl }).toEqual({ rules: 1, webhookUrl: null });
    expect(await s.notified(id)).toEqual([own, channel.id].sort());
    const [created] = (await s.channels()).filter((c) => c.id === channel.id);
    expect(created).toMatchObject({ type: 'webhook', enabled: true, name: 'Webhook hooks.example.com', config: expect.objectContaining({ url: ADDRESS }) });
    // The other rule was not asked about, and a second rule finds the channel.
    expect((await s.detail(other)).webhookUrl).toBe(ADDRESS);
    expect((await s.convert(other)).json().channel.id).toBe(channel.id);
    expect((await s.channels()).filter((c) => c.type === 'webhook')).toHaveLength(1);
    expect((await s.convert(id)).statusCode).toBe(409);
    const audit = await db.selectFrom('audit_log').select(['action', 'metadata']).where('organization_id', '=', s.orgId).execute();
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['channel.created', 'rule.updated']));
    expect(JSON.stringify(audit)).not.toContain('secret');
  });

  it('for every rule with the address, on synced ones in the tuning, and the defaults stay', async () => {
    const s = await setup();
    const fallback = await s.email('default');
    await db.insertInto('organization_default_channels').values({ organization_id: s.orgId, channel_id: fallback, event_type: 'sigma' }).execute();
    const custom = await s.rule('Custom');
    const synced = await s.rule('Synced', { sigmahq_path: 'rules/a.yml', sigmahq_commit: 'c' });
    const elsewhere = await s.rule('Elsewhere', { webhook_url: 'https://other.example.com/x' });
    await db.insertInto('sigma_rule_overrides').values({ sigma_rule_id: synced, organization_id: s.orgId, notes: 'keep' }).execute();

    const response = await s.convert(custom, { sameAddress: true });
    expect(response.json().rules).toBe(2);
    const expected = [fallback, response.json().channel.id].sort();
    expect(await s.notified(custom)).toEqual(expected);
    expect(await s.notified(synced)).toEqual(expected);
    expect((await s.detail(synced)).override).toMatchObject({ notes: 'keep' });
    expect((await s.detail(elsewhere)).webhookUrl).toBe('https://other.example.com/x');
    expect(await s.notified(elsewhere)).toEqual([]);
  });

  it('is for owners and admins, inside the organization and its limit', async () => {
    const [s, other] = [await setup(), await setup()];
    const id = await s.rule('Old');
    const theirs = await other.rule('Theirs');
    const member = await createOrgMemberWithSession(s.orgId, 'member');
    expect((await s.convert(id, {}, member.headers as never)).statusCode).toBe(403);
    expect((await s.convert(id, {}, other.headers)).statusCode).toBe(403);
    expect((await s.convert(theirs)).statusCode).toBe(404);
    await s.convert(id, { sameAddress: true });
    expect((await other.detail(theirs)).webhookUrl).toBe(ADDRESS);

    const broken = await s.rule('Broken', { webhook_url: 'nonsense' });
    expect((await s.convert(broken)).statusCode).toBe(400);
    expect((await s.detail(broken)).webhookUrl).toBe('nonsense');
  });
});
