import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/connection.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { truncateAllTables, createTestContext, createTestUser, createTestProject } from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const ERROR_TOOLS = ['list_error_groups', 'get_error_group', 'get_error_group_logs'];

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

describe('MCP error tools', () => {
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

  async function tokenFor(
    ctx: Ctx,
    opts: { scopes?: Array<'logs' | 'errors'>; allProjects?: boolean; projectIds?: string[] } = {},
  ) {
    const { token } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: opts.scopes ?? ['errors'],
      allProjects: opts.allProjects ?? true,
      projectIds: opts.projectIds ?? [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  async function seedGroup(
    ctx: Ctx,
    over: { projectId?: string | null; message?: string; assignedTo?: string; resolvedBy?: string } = {},
  ) {
    const row = await db
      .insertInto('error_groups')
      .values({
        organization_id: ctx.organization.id,
        project_id: over.projectId === undefined ? ctx.project.id : over.projectId,
        fingerprint: randomUUID(),
        exception_type: 'TypeError',
        exception_message: over.message ?? 'x is undefined',
        language: 'nodejs',
        occurrence_count: 3,
        first_seen: new Date(Date.now() - 3600_000),
        last_seen: new Date(),
        affected_services: ['svc-a'],
        sample_log_id: null,
        merge_key: null,
        last_notified_at: null,
        resolved_at: null,
        resolved_by: over.resolvedBy ?? null,
        assigned_to: over.assignedTo ?? null,
        regressed_at: null,
        ignored_until: null,
        ignore_until_count: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return row;
  }

  it('lists the three tools for a token with errors, not without, never for an API key', async () => {
    const ctx = await createTestContext();
    const withErrors = await rpc(await tokenFor(ctx), 'tools/list');
    const names: string[] = withErrors.result.tools.map((t: { name: string }) => t.name);
    for (const n of ERROR_TOOLS) expect(names).toContain(n);
    for (const t of withErrors.result.tools.filter((t: { name: string }) => ERROR_TOOLS.includes(t.name))) {
      expect(t.annotations.readOnlyHint).toBe(true);
    }

    const without = await rpc(await tokenFor(ctx, { scopes: ['logs'] }), 'tools/list');
    for (const t of without.result.tools) expect(ERROR_TOOLS).not.toContain(t.name);

    const key = await rpc({ 'x-api-key': ctx.apiKey.plainKey }, 'tools/list');
    for (const t of key.result.tools) expect(ERROR_TOOLS).not.toContain(t.name);
  });

  it('lists only the groups of the chosen project', async () => {
    const ctx = await createTestContext();
    const project2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const mine = await seedGroup(ctx);
    await seedGroup(ctx, { projectId: project2.id, message: 'other project' });
    await seedGroup(ctx, { projectId: null, message: 'no project' });

    const r = await call(await tokenFor(ctx), 'list_error_groups', { projectId: ctx.project.id });
    expect(r.isError).toBe(false);
    expect(r.data.groups.map((g: { id: string }) => g.id)).toEqual([mine.id]);
    expect(r.data.total).toBe(1);
    expect(r.data.hasMore).toBe(false);
  });

  it('gets a group with trend and shows display names, never emails', async () => {
    const ctx = await createTestContext();
    const assignee = await createTestUser({ email: 'assignee-secret@example.com', name: 'Alice Assignee' });
    const resolver = await createTestUser({ email: 'resolver-secret@example.com', name: 'Rita Resolver' });
    const g = await seedGroup(ctx, { assignedTo: assignee.id, resolvedBy: resolver.id });

    const h = await tokenFor(ctx);
    const r = await call(h, 'get_error_group', { groupId: g.id });
    expect(r.isError).toBe(false);
    expect(r.data.group.assignee).toBe('Alice Assignee');
    expect(r.data.group.resolvedBy).toBe('Rita Resolver');
    expect(Array.isArray(r.data.trend)).toBe(true);
    expect(r.text).not.toContain('secret@example.com');

    const list = await call(h, 'list_error_groups', { projectId: ctx.project.id });
    expect(list.text).not.toContain('secret@example.com');
    expect(list.data.groups[0].assignee).toBe('Alice Assignee');
  });

  it('returns events with frames, cutting the stack trace and the code context', async () => {
    const ctx = await createTestContext();
    const g = await seedGroup(ctx);
    const exc = await db
      .insertInto('exceptions')
      .values({
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        log_id: randomUUID(),
        exception_type: 'TypeError',
        exception_message: 'x is undefined',
        language: 'nodejs',
        fingerprint: g.fingerprint,
        raw_stack_trace: 'a'.repeat(6000),
        frame_count: 1,
        service: 'svc-a',
        top_frame: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('stack_frames')
      .values({
        exception_id: exc.id,
        frame_index: 0,
        file_path: 'src/app.ts',
        function_name: 'run',
        line_number: 10,
        column_number: 4,
        is_app_code: true,
        code_context: { pre: ['1', '2', '3', '4', '5'], line: 'boom()', post: ['6', '7', '8', '9', '10'] },
        metadata: null,
        original_file: null,
        original_line: null,
        original_column: null,
        original_function: null,
      })
      .execute();

    const h = await tokenFor(ctx);
    const r = await call(h, 'get_error_group', { groupId: g.id, events: 2 });
    expect(r.isError).toBe(false);
    expect(r.data.events.length).toBe(1);
    const ev = r.data.events[0];
    expect(ev.rawStackTrace.length).toBeLessThan(4200);
    expect(ev.rawStackTrace).toContain('truncated');
    const f = ev.frames[0];
    expect(f).toMatchObject({ file: 'src/app.ts', function: 'run', line: 10, column: 4, inApp: true });
    expect(f.codeContext.pre.length + 1 + f.codeContext.post.length).toBeLessThanOrEqual(7);
    expect(f.codeContext.line).toBe('boom()');

    const none = await call(h, 'get_error_group', { groupId: g.id, events: 0 });
    expect(none.data.events).toEqual([]);

    const logs = await call(h, 'get_error_group_logs', { groupId: g.id });
    expect(logs.isError).toBe(false);
    expect(Array.isArray(logs.data.logs)).toBe(true);
    expect(logs.data.total).toBeGreaterThan(0);
  });

  it('answers the same for a group of another project, another organization and a missing group', async () => {
    const ctx = await createTestContext();
    const project2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const otherProjectGroup = await seedGroup(ctx, { projectId: project2.id, message: 'secret-project-group' });
    const foreign = await createTestContext();
    const foreignGroup = await seedGroup(foreign, { message: 'secret-foreign-group' });

    const h = await tokenFor(ctx, { allProjects: false, projectIds: [ctx.project.id] });
    const texts: string[] = [];
    for (const id of [otherProjectGroup.id, foreignGroup.id, randomUUID()]) {
      for (const tool of ERROR_TOOLS.slice(1)) {
        const r = await call(h, tool, { groupId: id });
        expect(r.isError).toBe(true);
        expect(r.text).toContain('not accessible');
        expect(r.text).not.toContain('secret-');
        texts.push(r.text);
      }
    }
    expect(new Set(texts.filter((t) => t.includes('Error group'))).size).toBe(1);
  });

  it('hides a project-less group from partial reach and shows it for full reach', async () => {
    const ctx = await createTestContext();
    const project2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const orphan = await seedGroup(ctx, { projectId: null, message: 'orphan group' });

    const partial = await tokenFor(ctx, { allProjects: false, projectIds: [ctx.project.id] });
    const hidden = await call(partial, 'get_error_group', { groupId: orphan.id });
    expect(hidden.isError).toBe(true);
    expect(hidden.text).toContain('not accessible');

    const full = await tokenFor(ctx);
    const seen = await call(full, 'get_error_group', { groupId: orphan.id });
    expect(seen.isError).toBe(false);
    expect(seen.data.group.exceptionMessage).toBe('orphan group');
    expect(project2.id).toBeTruthy();
  });
});
