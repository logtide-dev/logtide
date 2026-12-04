import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import {
  truncateAllTables,
  createTestContext,
  createTestUser,
  createTestProject,
  createTestAlertRule,
} from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

describe('MCP channel and member tools', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function rpc(headers: Record<string, string>, method: string, params?: unknown) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...headers },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  async function call(headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) {
    const body = await rpc(headers, 'tools/call', { name, arguments: args });
    const text: string = body.result.content[0].text;
    return { isError: body.result.isError === true, text, data: body.result.isError ? null : JSON.parse(text) };
  }

  async function token(
    ctx: Awaited<ReturnType<typeof createTestContext>>,
    over: {
      scopes?: ('logs' | 'alerts' | 'security')[];
      writeScopes?: ('alerts' | 'security')[];
      allProjects?: boolean;
      projectIds?: string[];
    } = {},
  ) {
    const { token: plain } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: over.scopes ?? ['logs', 'alerts'],
      writeScopes: over.writeScopes ?? [],
      allProjects: over.allProjects ?? true,
      projectIds: over.projectIds ?? [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${plain}` };
  }

  async function seedChannels(organizationId: string) {
    const hook = await notificationChannelsService.createChannel(organizationId, {
      name: 'Ops webhook',
      type: 'webhook',
      config: {
        url: 'https://hooks.example.com/SECRET-URL-TOKEN',
        headers: { 'X-Secret': 'SECRET-HEADER-VALUE' },
        auth: { type: 'bearer', token: 'SECRET-BEARER' },
      },
    });
    const pd = await notificationChannelsService.createChannel(organizationId, {
      name: 'On call',
      type: 'pagerduty',
      config: { routingKey: 'SECRETROUTINGKEY0123456789abcdef' },
    });
    const mail = await notificationChannelsService.createChannel(organizationId, {
      name: 'Team mail',
      type: 'email',
      config: { recipients: ['secret-recipient@example.com'] },
    });
    return { hook, pd, mail };
  }

  function expectNoSecrets(text: string) {
    for (const s of ['SECRET', 'hooks.example.com', 'secret-recipient', '@', 'routingKey', 'config', 'recipients']) {
      expect(text).not.toContain(s);
    }
  }

  it('list_notification_channels returns four fields and no config', async () => {
    const ctx = await createTestContext();
    const { hook, pd, mail } = await seedChannels(ctx.organization.id);
    const res = await call(await token(ctx), 'list_notification_channels');
    expect(res.isError).toBe(false);
    expectNoSecrets(res.text);
    const channels = res.data.channels as Record<string, unknown>[];
    expect(channels).toHaveLength(3);
    for (const c of channels) expect(Object.keys(c).sort()).toEqual(['enabled', 'id', 'name', 'type']);
    expect(channels.map((c) => c.id).sort()).toEqual([hook.id, pd.id, mail.id].sort());
  });

  it('list_notification_channels works with a project API key', async () => {
    const ctx = await createTestContext();
    await seedChannels(ctx.organization.id);
    const res = await call({ 'x-api-key': ctx.apiKey.plainKey }, 'list_notification_channels');
    expect(res.isError).toBe(false);
    expect(res.data.channels).toHaveLength(3);
    expectNoSecrets(res.text);
  });

  it('list_notification_channels works with a token reaching one project only', async () => {
    const ctx = await createTestContext();
    await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    await seedChannels(ctx.organization.id);
    const res = await call(
      await token(ctx, { allProjects: false, projectIds: [ctx.project.id] }),
      'list_notification_channels',
    );
    expect(res.isError).toBe(false);
    expect(res.data.channels).toHaveLength(3);
  });

  it('list_notification_channels refuses another organization and a token without alerts', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    await seedChannels(other.organization.id);
    const res = await call(await token(ctx), 'list_notification_channels', { organizationId: other.organization.id });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('not found or not accessible');

    const body = await rpc(await token(ctx, { scopes: ['logs'] }), 'tools/list');
    const names: string[] = body.result.tools.map((t: { name: string }) => t.name);
    expect(names).not.toContain('list_notification_channels');
  });

  it('list_notification_channels is offered to a security read and write token without alerts', async () => {
    const ctx = await createTestContext();
    await seedChannels(ctx.organization.id);
    const rw = await token(ctx, { scopes: ['security'], writeScopes: ['security'] });
    const names: string[] = (await rpc(rw, 'tools/list')).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain('list_notification_channels');
    const res = await call(rw, 'list_notification_channels');
    expect(res.isError).toBe(false);
    expect(res.data.channels).toHaveLength(3);
    expectNoSecrets(res.text);

    const readOnly = await token(ctx, { scopes: ['security'] });
    const readNames: string[] = (await rpc(readOnly, 'tools/list')).result.tools.map((t: { name: string }) => t.name);
    expect(readNames).not.toContain('list_notification_channels');
  });

  it('list_alert_rules includes the channels of each rule', async () => {
    const ctx = await createTestContext();
    const { hook, mail } = await seedChannels(ctx.organization.id);
    const withChannels = await createTestAlertRule({
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      name: 'R1',
    });
    const without = await createTestAlertRule({
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      name: 'R2',
    });
    await notificationChannelsService.setAlertRuleChannels(withChannels.id, [hook.id, mail.id], ctx.organization.id);
    const res = await call(await token(ctx), 'list_alert_rules');
    expectNoSecrets(res.text);
    const rules = res.data.rules as { id: string; channels: { id: string }[] }[];
    const r1 = rules.find((r) => r.id === withChannels.id)!;
    const r2 = rules.find((r) => r.id === without.id)!;
    expect(r1.channels.map((c) => c.id).sort()).toEqual([hook.id, mail.id].sort());
    expect(r2.channels).toEqual([]);
  });

  it('list_members returns id, name and role without any email', async () => {
    const ctx = await createTestContext();
    const member = await createTestUser({ email: 'member-private@example.com', name: 'Mia Member' });
    await db
      .insertInto('organization_members')
      .values({ user_id: member.id, organization_id: ctx.organization.id, role: 'member' })
      .execute();
    const res = await call(await token(ctx, { writeScopes: ['alerts'] }), 'list_members');
    expect(res.isError).toBe(false);
    expect(res.text).not.toContain('@');
    const members = res.data.members as Record<string, unknown>[];
    expect(members).toHaveLength(2);
    for (const m of members) expect(Object.keys(m).sort()).toEqual(['id', 'name', 'role']);
    expect(members.find((m) => m.name === 'Mia Member')).toMatchObject({ id: member.id, role: 'member' });
  });

  it('list_members is absent for a read-only token and for an API key', async () => {
    const ctx = await createTestContext();
    for (const headers of [await token(ctx), { 'x-api-key': ctx.apiKey.plainKey }]) {
      const body = await rpc(headers, 'tools/list');
      const names: string[] = body.result.tools.map((t: { name: string }) => t.name);
      expect(names).not.toContain('list_members');
    }
  });

  it('list_members refuses another organization', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    const res = await call(await token(ctx, { writeScopes: ['alerts'] }), 'list_members', {
      organizationId: other.organization.id,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('not found or not accessible');
  });
});
