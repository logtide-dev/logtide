import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { receiversService } from '../../../modules/receivers/service.js';
import { truncateAllTables, createTestContext, createOrgMemberWithSession } from '../../helpers/index.js';

describe('editing a receiver and trying its field mapping', () => {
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

  async function setup() {
    const ctx = await createTestContext();
    const admin = await createOrgMemberWithSession(ctx.organization.id, 'admin');
    const { id } = await receiversService.createReceiver({
      projectId: ctx.project.id,
      name: 'ci',
      adapterType: 'generic',
      fieldMapping: { message: 'wrong.path' },
    });
    const eventId = await receiversService.recordEvent(id, {
      build: { text: 'Build failed', severity: 'fatal', app: 'api' },
    });
    const base = `/api/v1/projects/${ctx.project.id}/receivers/${id}`;
    const row = () => db.selectFrom('receivers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    return { ctx, admin, id, eventId, base, row };
  }

  const mapping = { message: 'build.text', level: 'build.severity', service: 'build.app' };

  it('renames and fixes the mapping, and records it', async () => {
    const { admin, id, base, row } = await setup();
    const res = await app.inject({
      method: 'PATCH',
      url: base,
      headers: admin.headers,
      payload: { name: 'ci builds', fieldMapping: mapping },
    });
    expect(res.statusCode).toBe(200);
    expect(await row()).toMatchObject({ name: 'ci builds', field_mapping: mapping, adapter_type: 'generic' });
    const audit = await db.selectFrom('audit_log').select('action').where('resource_id', '=', id).execute();
    expect(audit.map((a) => a.action)).toContain('receiver.updated');
  });

  it('refuses a mapping on an adapter that ignores it, and a type change', async () => {
    const { admin, ctx, base, row } = await setup();
    const github = await receiversService.createReceiver({ projectId: ctx.project.id, name: 'gh', adapterType: 'github' });
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${ctx.project.id}/receivers/${github.id}`,
      headers: admin.headers,
      payload: { fieldMapping: mapping },
    });
    expect(res.statusCode).toBe(400);
    const typed = await app.inject({ method: 'PATCH', url: base, headers: admin.headers, payload: { adapterType: 'github' } });
    expect(typed.statusCode).toBe(400);
    expect((await row()).adapter_type).toBe('generic');
  });

  it('shows the log a past event would become, and stores nothing', async () => {
    const { admin, id, eventId, base, row } = await setup();
    const receiverBefore = await row();
    const eventBefore = await db.selectFrom('receiver_events').selectAll().where('id', '=', eventId).executeTakeFirstOrThrow();

    const res = await app.inject({
      method: 'POST',
      url: `${base}/test-mapping`,
      headers: admin.headers,
      payload: { eventId, fieldMapping: mapping },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().error).toBeNull();
    expect(res.json().log).toMatchObject({ message: 'Build failed', level: 'critical', service: 'api' });
    expect(await row()).toEqual(receiverBefore);
    expect(
      await db.selectFrom('receiver_events').selectAll().where('id', '=', eventId).executeTakeFirstOrThrow()
    ).toEqual(eventBefore);
    expect(await db.selectFrom('receiver_events').select('id').where('receiver_id', '=', id).execute()).toHaveLength(1);
    expect(await db.selectFrom('logs').select('id').execute()).toHaveLength(0);
  });

  it('says why a mapped event would not become a log', async () => {
    const { admin, id, base } = await setup();
    const eventId = await receiversService.recordEvent(id, { ts: 8.64e15 });
    const res = await app.inject({
      method: 'POST',
      url: `${base}/test-mapping`,
      headers: admin.headers,
      payload: { eventId, fieldMapping: { timestamp: 'ts' } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().log).toBeNull();
    expect(res.json().error).toBeTruthy();
  });

  it('keeps members, strangers and the events of other receivers out', async () => {
    const { ctx, admin, eventId, base } = await setup();
    const member = await createOrgMemberWithSession(ctx.organization.id, 'member');
    const test = (url: string, headers: Record<string, string>, id: string) =>
      app.inject({ method: 'POST', url: `${url}/test-mapping`, headers, payload: { eventId: id, fieldMapping: mapping } });

    expect((await test(base, member.headers, eventId)).statusCode).toBe(403);

    const other = await createTestContext();
    const stranger = await createOrgMemberWithSession(other.organization.id, 'admin');
    expect((await test(base, stranger.headers, eventId)).statusCode).toBe(404);

    const theirs = await receiversService.createReceiver({ projectId: other.project.id, name: 't', adapterType: 'generic' });
    const theirEvent = await receiversService.recordEvent(theirs.id, { secret: 'theirs' });
    const res = await test(base, admin.headers, theirEvent);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('theirs');
  });

  it('refuses a write on a receiver changed since it was opened, and says what it is now', async () => {
    const { admin, base, row } = await setup();
    const opened = { name: 'ci', fieldMapping: { message: 'wrong.path' } };
    await db.updateTable('receivers').set({ field_mapping: mapping }).execute();

    const res = await app.inject({
      method: 'PATCH',
      url: base,
      headers: admin.headers,
      payload: { name: 'renamed', expected: opened },
    });

    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toContain('build.severity');
    expect(await row()).toMatchObject({ name: 'ci', field_mapping: mapping });
    const fresh = await app.inject({
      method: 'PATCH',
      url: base,
      headers: admin.headers,
      // Key order does not matter.
      payload: { name: 'renamed', expected: { fieldMapping: { service: 'build.app', level: 'build.severity', message: 'build.text' }, name: 'ci' } },
    });
    expect(fresh.statusCode).toBe(200);
  });

  it('refuses incident settings on a receiver whose settings changed since it was opened', async () => {
    const { admin, base, row } = await setup();
    const theirs = { output: 'both', notify: true, mapping: { title: 't', key: 'k' } };
    await db.updateTable('receivers').set({ incident_settings: JSON.stringify(theirs) as never }).execute();
    const patch = (expected: object) =>
      app.inject({ method: 'PATCH', url: base, headers: admin.headers, payload: { incidentSettings: { output: 'logs' }, expected } });

    const stale = await patch({ name: 'ci', incidentSettings: null });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().current.incidentSettings).toEqual(theirs);
    expect(await row()).toMatchObject({ incident_settings: theirs });

    expect((await patch({ name: 'ci', incidentSettings: theirs })).statusCode).toBe(200);
    expect(await row()).toMatchObject({ incident_settings: { output: 'logs' } });
  });

  it('caps a new or changed level map at 100 entries, and leaves a stored larger one usable', async () => {
    const { admin, ctx, base, eventId } = await setup();
    const levelMap = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`l${i}`, 'info' as const]));
    const create = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${ctx.project.id}/receivers`,
      headers: admin.headers,
      payload: { name: 'big', adapterType: 'generic', fieldMapping: { levelMap } },
    });
    expect(create.statusCode).toBe(400);
    const patch = (payload: object) => app.inject({ method: 'PATCH', url: base, headers: admin.headers, payload });
    expect((await patch({ fieldMapping: { levelMap } })).statusCode).toBe(400);

    await db.updateTable('receivers').set({ field_mapping: { levelMap } }).execute();
    expect((await patch({ fieldMapping: { levelMap, message: 'build.text' } })).statusCode).toBe(200);
    const tried = await app.inject({
      method: 'POST',
      url: `${base}/test-mapping`,
      headers: admin.headers,
      payload: { eventId, fieldMapping: { levelMap } },
    });
    expect(tried.statusCode).toBe(200);
  });
});
