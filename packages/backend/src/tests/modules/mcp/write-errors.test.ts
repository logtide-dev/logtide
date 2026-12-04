import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { truncateAllTables, createTestContext, createTestProject, createTestUser } from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

describe('MCP error group write tools', () => {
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

  async function raw(headers: Record<string, string>, method: string, params?: unknown) {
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
    const body = await raw(headers, 'tools/call', { name, arguments: args });
    if (body.error) return { isError: true, text: String(body.error.message), data: null };
    const text: string = body.result.content[0].text;
    const isError = body.result.isError === true;
    return { isError, text, data: isError ? null : JSON.parse(text) };
  }

  type Ctx = Awaited<ReturnType<typeof createTestContext>>;

  async function orgToken(ctx: Ctx, over: { writeScopes?: 'errors'[]; allProjects?: boolean; projectIds?: string[] } = {}) {
    const { token } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: ['errors'],
      writeScopes: over.writeScopes ?? ['errors'],
      allProjects: over.allProjects ?? true,
      projectIds: over.projectIds ?? [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  async function userToken(userId: string) {
    const { token } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId,
      createdBy: userId,
      name: 'p',
      scopes: ['errors'],
      writeScopes: ['errors'],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  async function seedGroup(ctx: Ctx, projectId: string | null = ctx.project.id) {
    return db
      .insertInto('error_groups')
      .values({
        organization_id: ctx.organization.id,
        project_id: projectId,
        fingerprint: randomUUID(),
        exception_type: 'TypeError',
        exception_message: 'x is undefined',
        language: 'nodejs',
        occurrence_count: 3,
        first_seen: new Date(Date.now() - 3600_000),
        last_seen: new Date(),
        affected_services: ['svc-a'],
        sample_log_id: null,
        merge_key: null,
        last_notified_at: null,
        resolved_at: null,
        resolved_by: null,
        assigned_to: null,
        regressed_at: null,
        ignored_until: null,
        ignore_until_count: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async function row(id: string) {
    return db.selectFrom('error_groups').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  }

  async function auditRows(organizationId: string) {
    return db
      .selectFrom('audit_log')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('action', '=', 'errorgroup.updated')
      .orderBy('time', 'asc')
      .execute();
  }

  it('resolves, reopens and ignores a group with an mcp audit row (organization token, no user)', async () => {
    const ctx = await createTestContext();
    const g = await seedGroup(ctx);
    const h = await orgToken(ctx);

    const resolved = await call(h, 'update_error_group', { groupId: g.id, action: 'resolve' });
    expect(resolved.isError).toBe(false);
    expect(resolved.data.group).toMatchObject({ id: g.id, status: 'resolved' });
    expect((await row(g.id)).resolved_by).toBeNull();

    const reopened = await call(h, 'update_error_group', { groupId: g.id, action: 'reopen' });
    expect(reopened.data.group.status).toBe('open');

    const until = new Date(Date.now() + 86_400_000).toISOString();
    const ignored = await call(h, 'update_error_group', { groupId: g.id, action: 'ignore', ignoreUntil: until });
    expect(ignored.data.group.status).toBe('ignored');
    expect(ignored.data.group.ignoredUntil).not.toBeNull();

    const audit = await auditRows(ctx.organization.id);
    expect(audit).toHaveLength(3);
    expect(audit[0].resource_id).toBe(g.id);
    expect(audit[0].metadata).toMatchObject({ via: 'mcp', action: 'resolve' });
  });

  it('a personal token stamps the resolver', async () => {
    const ctx = await createTestContext();
    const g = await seedGroup(ctx);
    const res = await call(await userToken(ctx.user.id), 'update_error_group', { groupId: g.id, action: 'resolve' });
    expect(res.isError).toBe(false);
    expect((await row(g.id)).resolved_by).toBe(ctx.user.id);
  });

  it('assigns to a member and unassigns with null; no email in the result', async () => {
    const ctx = await createTestContext();
    const g = await seedGroup(ctx);
    const h = await orgToken(ctx);
    const res = await call(h, 'update_error_group', { groupId: g.id, action: 'assign', assigneeId: ctx.user.id });
    expect(res.isError).toBe(false);
    expect(res.data.group.assignee).toBe(ctx.user.name);
    expect(res.text).not.toContain(ctx.user.email);
    const cleared = await call(h, 'update_error_group', { groupId: g.id, action: 'assign', assigneeId: null });
    expect(cleared.data.group.assignee).toBeNull();
  });

  it('refuses a member of another organization as assignee and writes nothing', async () => {
    const ctx = await createTestContext();
    const outsider = await createTestUser({ email: `outsider-${randomUUID()}@example.com` });
    const g = await seedGroup(ctx);
    const res = await call(await orgToken(ctx), 'update_error_group', { groupId: g.id, action: 'assign', assigneeId: outsider.id });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('not a member');
    expect((await row(g.id)).assigned_to).toBeNull();
    expect(await auditRows(ctx.organization.id)).toHaveLength(0);
  });

  it('returns the service message for a past ignoreUntil and writes no audit row', async () => {
    const ctx = await createTestContext();
    const g = await seedGroup(ctx);
    const res = await call(await orgToken(ctx), 'update_error_group', {
      groupId: g.id,
      action: 'ignore',
      ignoreUntil: new Date(Date.now() - 1000).toISOString(),
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('in the future');
    expect((await row(g.id)).status).toBe('open');
    expect(await auditRows(ctx.organization.id)).toHaveLength(0);
  });

  it('rejects inconsistent arguments', async () => {
    const ctx = await createTestContext();
    const g = await seedGroup(ctx);
    const h = await orgToken(ctx);
    expect((await call(h, 'update_error_group', { groupId: g.id, action: 'assign' })).isError).toBe(true);
    expect((await call(h, 'update_error_group', { groupId: g.id, action: 'resolve', assigneeId: ctx.user.id })).isError).toBe(true);
    expect((await call(h, 'update_error_group', { groupId: g.id, action: 'resolve', ignoreUntilCount: 5 })).isError).toBe(true);
    expect((await call(h, 'update_error_group', { groupId: g.id, action: 'resolve', extra: 1 })).isError).toBe(true);
    expect((await row(g.id)).status).toBe('open');
  });

  it('does not reach a group of an unreachable project, another organization or a project-less group for partial reach', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    const hiddenProject = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const hidden = await seedGroup(ctx, hiddenProject.id);
    const foreign = await seedGroup(other);
    const wide = await seedGroup(ctx, null);
    const h = await orgToken(ctx, { allProjects: false, projectIds: [ctx.project.id] });
    for (const g of [hidden, foreign, wide]) {
      const res = await call(h, 'update_error_group', { groupId: g.id, action: 'resolve' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('not found or not accessible');
      expect((await row(g.id)).status).toBe('open');
    }
    expect(await auditRows(ctx.organization.id)).toHaveLength(0);
  });

  it('is not offered to a read-only token or an API key', async () => {
    const ctx = await createTestContext();
    const g = await seedGroup(ctx);
    for (const h of [await orgToken(ctx, { writeScopes: [] }), { 'x-api-key': ctx.apiKey.plainKey }]) {
      const listed = await raw(h, 'tools/list');
      expect((listed.result.tools as { name: string }[]).map((t) => t.name)).not.toContain('update_error_group');
      expect((await call(h, 'update_error_group', { groupId: g.id, action: 'resolve' })).isError).toBe(true);
    }
    expect((await row(g.id)).status).toBe('open');
  });

  it('is offered with write annotations to a token with write on errors', async () => {
    const ctx = await createTestContext();
    const listed = await raw(await orgToken(ctx), 'tools/list');
    const tool = (listed.result.tools as { name: string; annotations: Record<string, boolean> }[]).find(
      (t) => t.name === 'update_error_group',
    );
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});
