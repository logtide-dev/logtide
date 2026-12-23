import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/connection.js';
import { capabilities } from '../../../capabilities/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { truncateAllTables, createTestContext, createTestUser, createTestProject, createTestLog } from '../../helpers/index.js';
import { MAX_MESSAGE_CHARS, MAX_METADATA_JSON_CHARS } from '../../../modules/mcp/output.js';
import {
  MAX_CODE_LINE_CHARS,
  MAX_DETAIL_MESSAGE_CHARS,
  MAX_FRAMES_PER_EVENT,
  MAX_LIST_MESSAGE_CHARS,
} from '../../../modules/mcp/views/errors.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const ERROR_TOOLS = ['list_error_groups', 'get_error_group', 'get_error_group_logs'];

const GROUP_FIELDS = [
  'affectedServices', 'assignee', 'exceptionMessage', 'exceptionType', 'firstSeen', 'id', 'ignoreUntilCount',
  'ignoredUntil', 'issue', 'language', 'lastSeen', 'occurrenceCount', 'projectId', 'projectName', 'regressedAt',
  'resolvedAt', 'resolvedBy', 'sampleLogId', 'status',
];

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

  it('bounds a from and to range and applies no default window', async () => {
    const ctx = await createTestContext();
    const h = await tokenFor(ctx);
    const old = await seedGroup(ctx, { message: 'ancient' });
    await db
      .updateTable('error_groups')
      .set({ last_seen: new Date('2020-01-01T00:00:00Z'), first_seen: new Date('2020-01-01T00:00:00Z') } as never)
      .where('id', '=', old.id)
      .execute();
    const open = await call(h, 'list_error_groups', { projectId: ctx.project.id });
    expect(open.data.groups.map((g: { id: string }) => g.id)).toEqual([old.id]);

    const reversed = await call(h, 'list_error_groups', {
      projectId: ctx.project.id,
      from: '2026-01-02T00:00:00Z',
      to: '2026-01-01T00:00:00Z',
    });
    expect(reversed.isError).toBe(true);
    expect(reversed.text).toBe('from must be before to');
    const wide = await call(h, 'list_error_groups', {
      projectId: ctx.project.id,
      from: '2026-01-01T00:00:00Z',
      to: '2026-03-01T00:00:00Z',
    });
    expect(wide.isError).toBe(true);
    expect(wide.text).toBe('Time range cannot exceed 31 days');
    const ok = await call(h, 'list_error_groups', {
      projectId: ctx.project.id,
      from: '2019-12-31T00:00:00Z',
      to: '2020-01-05T00:00:00Z',
    });
    expect(ok.data.groups).toHaveLength(1);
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

  it('returns events and logs with every bound applied and exact field sets', async () => {
    const ctx = await createTestContext();
    const longMessage = 'm'.repeat(6000);
    const g = await seedGroup(ctx, { message: longMessage });
    const log = await createTestLog({
      projectId: ctx.project.id,
      service: 'svc-a',
      level: 'error',
      message: 'L'.repeat(MAX_MESSAGE_CHARS + 500),
      metadata: { owner: 'leak-me@example.com', blob: 'b'.repeat(MAX_METADATA_JSON_CHARS + 100) },
    });
    const exc = await db
      .insertInto('exceptions')
      .values({
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        log_id: log.id,
        exception_type: 'TypeError',
        exception_message: longMessage,
        language: 'nodejs',
        fingerprint: g.fingerprint,
        raw_stack_trace: 'a'.repeat(6000),
        frame_count: 35,
        service: 'svc-a',
        top_frame: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('stack_frames')
      .values(
        Array.from({ length: 35 }, (_, i) => ({
          exception_id: exc.id,
          frame_index: i,
          file_path: `src/f${i}.ts`,
          function_name: 'run',
          line_number: 10,
          column_number: 4,
          is_app_code: true,
          code_context:
            i === 0
              ? { pre: ['1', '2', '3', '4', '5'], line: 'x'.repeat(400), post: ['6', '7', '8', '9', 'y'.repeat(400)] }
              : null,
          metadata: null,
          original_file: null,
          original_line: null,
          original_column: null,
          original_function: null,
        })),
      )
      .execute();

    const h = await tokenFor(ctx);

    const list = await call(h, 'list_error_groups', { projectId: ctx.project.id });
    expect(list.data.groups[0].exceptionMessage.length).toBeLessThanOrEqual(MAX_LIST_MESSAGE_CHARS + 3);
    expect(Object.keys(list.data.groups[0]).sort()).toEqual(GROUP_FIELDS);

    const r = await call(h, 'get_error_group', { groupId: g.id, events: 2 });
    expect(r.isError).toBe(false);
    expect(Object.keys(r.data.group).sort()).toEqual(GROUP_FIELDS);
    expect(r.data.group.exceptionMessage.length).toBeLessThanOrEqual(MAX_DETAIL_MESSAGE_CHARS + 3);
    expect(r.data.group.exceptionMessage.length).toBeGreaterThan(MAX_LIST_MESSAGE_CHARS + 3);
    expect(r.data.events.length).toBe(1);
    const ev = r.data.events[0];
    expect(Object.keys(ev).sort()).toEqual(
      ['exceptionMessage', 'exceptionType', 'frames', 'framesTruncated', 'id', 'log', 'occurredAt', 'rawStackTrace'],
    );
    expect(ev.exceptionMessage.length).toBeLessThanOrEqual(MAX_DETAIL_MESSAGE_CHARS + 3);
    expect(ev.rawStackTrace.length).toBeLessThan(4200);
    expect(ev.rawStackTrace).toContain('truncated');
    expect(ev.frames.length).toBe(MAX_FRAMES_PER_EVENT);
    expect(ev.framesTruncated).toBe(true);
    expect(ev.frames[0].file).toBe('src/f0.ts');
    expect(Object.keys(ev.frames[0]).sort()).toEqual(['codeContext', 'column', 'file', 'function', 'inApp', 'line']);
    const cc = ev.frames[0].codeContext;
    expect(cc.pre.length + 1 + cc.post.length).toBeLessThanOrEqual(7);
    expect(cc.line.length).toBeLessThanOrEqual(MAX_CODE_LINE_CHARS + 3);
    expect(cc.post.every((l: string) => l.length <= MAX_CODE_LINE_CHARS + 3)).toBe(true);
    expect(Object.keys(ev.log).sort()).toEqual(
      ['id', 'level', 'message', 'metadata', 'service', 'spanId', 'time', 'traceId'],
    );
    expect(ev.log.id).toBe(log.id);
    expect(ev.log.message).toContain('truncated');
    expect(ev.log.message.length).toBeLessThan(MAX_MESSAGE_CHARS + 200);
    expect(ev.log.metadata._truncated).toBe(true);
    expect(r.text).not.toContain('leak-me@example.com');

    const none = await call(h, 'get_error_group', { groupId: g.id, events: 0 });
    expect(none.data.events).toEqual([]);

    const logs = await call(h, 'get_error_group_logs', { groupId: g.id });
    expect(logs.isError).toBe(false);
    expect(logs.data.logs.length).toBe(1);
    const item = logs.data.logs[0];
    expect(Object.keys(item).sort()).toEqual(['id', 'message', 'metadata', 'service', 'time', 'traceId']);
    expect(item.id).toBe(log.id);
    expect(item.message).toContain('truncated');
    expect(item.metadata._truncated).toBe(true);
    expect(logs.text).not.toContain('leak-me@example.com');
  });

  it('refuses a list for a project outside the token reach', async () => {
    const ctx = await createTestContext();
    const project2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const h = await tokenFor(ctx, { allProjects: false, projectIds: [ctx.project.id] });
    const r = await call(h, 'list_error_groups', { projectId: project2.id });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('Project not found or not accessible');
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
    // a second project makes the token with one project a partial reach
    await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const orphan = await seedGroup(ctx, { projectId: null, message: 'orphan group' });

    const partial = await tokenFor(ctx, { allProjects: false, projectIds: [ctx.project.id] });
    const hidden = await call(partial, 'get_error_group', { groupId: orphan.id });
    expect(hidden.isError).toBe(true);
    expect(hidden.text).toContain('not accessible');

    const full = await tokenFor(ctx);
    const seen = await call(full, 'get_error_group', { groupId: orphan.id });
    expect(seen.isError).toBe(false);
    expect(seen.data.group.exceptionMessage).toBe('orphan group');
  });
  it('reports the feature as not enabled and returns no data when errors.enabled is off', async () => {
    const ctx = await createTestContext();
    const group = await seedGroup(ctx, { message: 'secret-while-off' });
    const h = await tokenFor(ctx);
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: ctx.organization.id, capability: 'errors.enabled', enabled: false, limit_value: null })
      .execute();
    capabilities.invalidate(ctx.organization.id);

    const calls = [
      await call(h, 'list_error_groups', {}),
      await call(h, 'get_error_group', { groupId: group.id }),
      await call(h, 'get_error_group_logs', { groupId: group.id }),
    ];
    for (const r of calls) {
      expect(r.isError).toBe(true);
      expect(r.text).toContain('not enabled');
      expect(r.text).not.toContain('secret-while-off');
    }

    await db.deleteFrom('organization_entitlements').execute();
    capabilities.invalidate(ctx.organization.id);
    const back = await call(h, 'list_error_groups', {});
    expect(back.isError).toBe(false);
    expect(back.data.groups.length).toBe(1);
  });
});
