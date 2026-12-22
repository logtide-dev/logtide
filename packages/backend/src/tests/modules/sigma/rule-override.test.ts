import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const queueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const github = vi.hoisted(() => ({
  getLatestCommit: vi.fn(),
  fetchRule: vi.fn(),
  fetchRulesByCategory: vi.fn(),
  fetchAllRules: vi.fn(),
}));

vi.mock('../../../queue/connection.js', async (orig) => ({
  ...((await orig()) as object),
  createQueue: vi.fn(() => ({ add: queueAdd })),
}));
vi.mock('../../../modules/sigma/github-client.js', async (orig) => ({
  ...((await orig()) as object),
  sigmahqClient: github,
}));

import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import { sigmaSyncService } from '../../../modules/sigma/sync-service.js';
import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { createTestContext, createTestProject, createTestSigmaRule } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';
import { createOrgMemberWithSession } from '../../helpers/roles.js';

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const PATH = 'rules/linux/builtin/boom.yml';
const yamlAt = (level: string) =>
  `title: Boom\nid: 11111111-1111-4111-8111-111111111111\nlevel: ${level}\nlogsource:\n  product: any\ndetection:\n  selection:\n    message|contains: boom\n  condition: selection\n`;

describe('tuning synced rules', () => {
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
    const second = await createTestProject({ organizationId: orgId, userId: ctx.user.id });
    const rule = await createTestSigmaRule({
      organizationId: orgId, title: 'Boom', level: 'medium', logsource: {},
      detection: { selection: { 'message|contains': 'boom' }, condition: 'selection' },
      emailRecipients: ['source@example.com'],
    });
    await db.updateTable('sigma_rules').set({ sigmahq_path: PATH, sigmahq_commit: 'old' }).where('id', '=', rule.id).execute();
    return { ...ctx, orgId, projectId: ctx.project.id, secondId: second.id, ruleId: rule.id, headers: auth(session.token) };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  const put = (s: Setup, payload: object, headers: Record<string, string> = s.headers) =>
    app.inject({
      method: 'PUT', url: `/api/v1/sigma/rules/${s.ruleId}/override`, headers,
      payload: { organizationId: s.orgId, ...payload },
    });
  const detail = async (s: Setup, id = s.ruleId) =>
    (await app.inject({ method: 'GET', url: `/api/v1/sigma/rules/${id}?organizationId=${s.orgId}`, headers: s.headers })).json().rule;
  const runIn = (s: Setup, projectId: string) =>
    processSigmaDetection({
      data: { logs: [{ message: 'boom', level: 'error', service: 'api', time: new Date() }], organizationId: s.orgId, projectId },
    });
  const events = (s: Setup) =>
    db.selectFrom('detection_events').select(['severity', 'project_id']).where('organization_id', '=', s.orgId).execute();

  it('changes severity, projects, notes and recipients in the engine, notices and views', async () => {
    const s = await setup();
    // Not critical: that opens an incident, whose notice stands for the rule's.
    const response = await put(s, {
      level: 'high', projectIds: [s.secondId], notes: 'ours', emailRecipients: ['soc@example.com'],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().rule).toMatchObject({
      level: 'high',
      emailRecipients: ['soc@example.com'],
      original: { level: 'medium', emailRecipients: ['source@example.com'], projectId: null },
      override: { level: 'high', projectIds: [s.secondId], notes: 'ours', sourceLevel: 'medium', sourceLevelChanged: false },
    });

    await runIn(s, s.projectId);
    expect(await events(s)).toEqual([]);
    await runIn(s, s.secondId);
    expect(await events(s)).toEqual([{ severity: 'high', project_id: s.secondId }]);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0][1]).toMatchObject({ rule_level: 'high', email_recipients: ['soc@example.com'] });

    const list = async (query: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/sigma/rules?organizationId=${s.orgId}&page=1&${query}`, headers: s.headers })).json().total;
    expect(await list('severity=high')).toBe(1);
    expect(await list('severity=medium')).toBe(0);
    expect(await list(`projectId=${s.secondId}`)).toBe(1);
    expect(await list(`projectId=${s.projectId}`)).toBe(0);

    const reset = await app.inject({
      method: 'DELETE', url: `/api/v1/sigma/rules/${s.ruleId}/override?organizationId=${s.orgId}`, headers: s.headers,
    });
    expect(reset.json().rule).toMatchObject({ level: 'medium', override: null, original: null, emailRecipients: ['source@example.com'] });
    expect(await SigmaDetectionEngine.loadActiveRules(s.orgId, s.projectId)).toHaveLength(1);
  });

  it('makes a project rule run in another project', async () => {
    const s = await setup();
    await db.updateTable('sigma_rules').set({ project_id: s.projectId }).where('id', '=', s.ruleId).execute();
    await put(s, { projectIds: [s.secondId] });
    expect(await SigmaDetectionEngine.loadActiveRules(s.orgId, s.secondId)).toHaveLength(1);
    expect(await SigmaDetectionEngine.loadActiveRules(s.orgId, s.projectId)).toHaveLength(0);
  });

  it('survives a synchronization and says the source changed its severity', async () => {
    const s = await setup();
    await put(s, { level: 'low', notes: 'keep' });
    github.getLatestCommit.mockResolvedValue('new');
    github.fetchRule.mockResolvedValue(yamlAt('high'));
    await sigmaSyncService.syncFromSigmaHQ({ organizationId: s.orgId, selection: { rules: [PATH] } });

    expect(await detail(s)).toMatchObject({
      level: 'low',
      original: { level: 'high' },
      override: { level: 'low', notes: 'keep', sourceLevel: 'medium', sourceLevelChanged: true },
    });
    // Saving it again takes note of the new source value.
    expect((await put(s, { level: 'low' })).json().rule.override.sourceLevelChanged).toBe(false);
  });

  it('notifies the tuned channels', async () => {
    const s = await setup();
    const channel = async (name: string) =>
      (await db.insertInto('notification_channels').values({
        organization_id: s.orgId, name, type: 'email', enabled: true,
        config: JSON.stringify({ recipients: [`${name}@example.com`] }) as any,
      }).returning('id').executeTakeFirstOrThrow()).id;
    const [source, tuned] = [await channel('source'), await channel('tuned')];
    await db.insertInto('sigma_rule_channels').values({ sigma_rule_id: s.ruleId, channel_id: source }).execute();
    await put(s, { channelIds: [tuned] });
    expect((await notificationChannelsService.getSigmaRuleChannels(s.ruleId, s.orgId)).map((c) => c.id)).toEqual([tuned]);
    const settings = await notificationChannelsService.getSigmaRuleChannels(s.ruleId);
    expect(settings.map((c) => c.id)).toEqual([tuned]);
  });

  it('the channels an old client sets on a synced rule are the ones notified, and the rest of the tuning stays', async () => {
    const s = await setup();
    const add = async (orgId: string, name: string) =>
      (await db.insertInto('notification_channels').values({
        organization_id: orgId, name, type: 'email', enabled: true,
        config: JSON.stringify({ recipients: [`${name}@example.com`] }) as any,
      }).returning('id').executeTakeFirstOrThrow()).id;
    const [source, first, second] = [await add(s.orgId, 'source'), await add(s.orgId, 'first'), await add(s.orgId, 'second')];
    await db.insertInto('sigma_rule_channels').values({ sigma_rule_id: s.ruleId, channel_id: source }).execute();
    await put(s, { level: 'low', notes: 'keep', channelIds: [first] });
    const patch = (channelIds: string[], id = s.ruleId) =>
      app.inject({ method: 'PATCH', url: `/api/v1/sigma/rules/${id}`, headers: s.headers, payload: { organizationId: s.orgId, channelIds } });
    const notified = async (id = s.ruleId) => (await notificationChannelsService.getSigmaRuleChannels(id, s.orgId)).map((c) => c.id);

    expect((await patch([second])).statusCode).toBe(200);
    expect(await notified()).toEqual([second]);
    expect((await detail(s)).override).toMatchObject({ level: 'low', notes: 'keep', channelIds: [second], sourceLevel: 'medium' });
    expect((await patch([])).statusCode).toBe(200);
    expect(await notified()).toEqual([]);

    // Another organization's channel is refused and nothing changes.
    const other = await createTestContext();
    expect((await patch([await add(other.organization.id, 'foreign')])).statusCode).toBe(404);
    expect((await detail(s)).override.channelIds).toEqual([]);

    // The source's own come back with a reset; a custom rule keeps its own place.
    await app.inject({ method: 'DELETE', url: `/api/v1/sigma/rules/${s.ruleId}/override?organizationId=${s.orgId}`, headers: s.headers });
    expect(await notified()).toEqual([source]);
    const custom = await createTestSigmaRule({ organizationId: s.orgId, title: 'Mine' });
    expect((await patch([first], custom.id)).statusCode).toBe(200);
    expect(await notified(custom.id)).toEqual([first]);
    expect(await db.selectFrom('sigma_rule_overrides').select('sigma_rule_id').where('sigma_rule_id', '=', custom.id).execute()).toEqual([]);
  });

  it('copies a rule into a disabled custom one that can be edited', async () => {
    const s = await setup();
    await put(s, { level: 'critical', projectIds: [s.secondId] });
    await db.insertInto('sigma_rule_exceptions').values({
      organization_id: s.orgId, sigma_rule_id: s.ruleId,
      conditions: JSON.stringify([{ field: 'service', operator: 'equals', values: ['ci'] }]),
    }).execute();
    const response = await app.inject({
      method: 'POST', url: `/api/v1/sigma/rules/${s.ruleId}/duplicate`, headers: s.headers, payload: { organizationId: s.orgId },
    });
    expect(response.statusCode).toBe(201);
    const copy = response.json().rule;
    expect(copy).toMatchObject({
      title: 'Boom (custom)', level: 'critical', projectId: s.secondId, source: 'custom', editable: true,
      enabled: false, override: null, exceptionCount: 1,
    });
    expect(copy.yaml).toContain('Boom (custom)');
    expect(copy.yaml).toContain('critical');
    // The copy keeps where it comes from and under which licence.
    const original = `https://github.com/SigmaHQ/sigma/blob/old/${PATH}`;
    expect(copy.attribution).toMatchObject({
      sourceUrl: original,
      license: { name: 'Detection Rule License 1.1' },
    });
    expect(copy.yaml).toContain(`source: ${original}`);
  });

  it('is for owners and admins, on SigmaHQ and pack rules, inside their organization', async () => {
    const s = await setup();
    const other = await setup();
    const member = await createOrgMemberWithSession(s.orgId, 'member');
    expect((await put(s, { level: 'low' }, member.headers)).statusCode).toBe(403);
    expect((await put(s, { level: 'low' }, other.headers)).statusCode).toBe(403);
    expect((await put({ ...other, ruleId: s.ruleId }, { level: 'low' })).statusCode).toBe(404);
    expect((await put(s, { projectIds: [other.projectId] })).statusCode).toBe(404);
    expect((await put(s, { projectIds: [] })).statusCode).toBe(400);

    const custom = await createTestSigmaRule({ organizationId: s.orgId });
    expect((await put({ ...s, ruleId: custom.id }, { level: 'low' })).statusCode).toBe(409);

    await put(s, { level: 'low' });
    const audit = await db.selectFrom('audit_log').select('action').where('organization_id', '=', s.orgId).execute();
    expect(audit.map((a) => a.action)).toContain('rule.updated');
  });
});
