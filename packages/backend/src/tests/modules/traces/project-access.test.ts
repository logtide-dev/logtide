import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { createTestContext, createTestUser, createTestOrganization, createTestProject } from '../../helpers/index.js';
import { resolveProjectsAccess } from '../../../modules/auth/verify-project-access.js';

const DAY = 24 * 3600_000;
const UNKNOWN = '00000000-0000-4000-8000-00000000dead';

async function createSession(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.insertInto('sessions').values({ user_id: userId, token, expires_at: new Date(Date.now() + DAY) }).execute();
  return token;
}

describe('resolveProjectsAccess', () => {
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let mine2: { id: string };
  let foreign: { id: string };
  let deleted: { id: string };

  beforeEach(async () => {
    ctx = await createTestContext();
    mine2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const otherOrg = await createTestOrganization();
    foreign = await createTestProject({ organizationId: otherOrg.id });
    deleted = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', deleted.id).execute();
  });

  it('returns the ids when the user may see every one', async () => {
    expect(await resolveProjectsAccess([ctx.project.id, mine2.id], ctx.user.id)).toEqual([ctx.project.id, mine2.id]);
  });

  it('is null when any id is foreign or unknown', async () => {
    expect(await resolveProjectsAccess([foreign.id, ctx.project.id], ctx.user.id)).toBeNull();
    expect(await resolveProjectsAccess([ctx.project.id, foreign.id, mine2.id], ctx.user.id)).toBeNull();
    expect(await resolveProjectsAccess([UNKNOWN], ctx.user.id)).toBeNull();
    expect(await resolveProjectsAccess([ctx.project.id, UNKNOWN], ctx.user.id)).toBeNull();
  });

  it('is null for a user outside the organization', async () => {
    const stranger = await createTestUser({ email: `s-${crypto.randomUUID()}@example.com` });
    expect(await resolveProjectsAccess([ctx.project.id], stranger.id)).toBeNull();
    expect(await resolveProjectsAccess([ctx.project.id, mine2.id], stranger.id)).toBeNull();
  });

  it('follows a member that is not the owner, and loses access when removed', async () => {
    const member = await createTestUser({ email: `member-${crypto.randomUUID()}@example.com` });
    expect(await resolveProjectsAccess([ctx.project.id, mine2.id], member.id)).toBeNull();
    await db.insertInto('organization_members').values({ user_id: member.id, organization_id: ctx.organization.id, role: 'member' }).execute();
    expect(await resolveProjectsAccess([ctx.project.id, mine2.id], member.id)).toEqual([ctx.project.id, mine2.id]);
    await db.deleteFrom('organization_members').where('user_id', '=', member.id).execute();
    expect(await resolveProjectsAccess([ctx.project.id, mine2.id], member.id)).toBeNull();
  });

  it('drops soft-deleted projects and refuses a list that is only deleted ones', async () => {
    expect(await resolveProjectsAccess([ctx.project.id, deleted.id], ctx.user.id)).toEqual([ctx.project.id]);
    expect(await resolveProjectsAccess([deleted.id], ctx.user.id)).toBeNull();
  });

  it('collapses a repeated id and an uppercase id', async () => {
    expect(await resolveProjectsAccess([ctx.project.id, ctx.project.id], ctx.user.id)).toEqual([ctx.project.id]);
    expect(await resolveProjectsAccess([ctx.project.id.toUpperCase()], ctx.user.id)).toEqual([ctx.project.id]);
  });

  it('reads once for a list of ids', async () => {
    const spy = vi.spyOn(db, 'selectFrom');
    try {
      await resolveProjectsAccess([ctx.project.id, mine2.id, foreign.id, UNKNOWN], ctx.user.id);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses an id that is not a UUID without touching the database', async () => {
    const spy = vi.spyOn(db, 'selectFrom');
    try {
      expect(await resolveProjectsAccess(['not-a-uuid'], ctx.user.id)).toBeNull();
      expect(await resolveProjectsAccess([ctx.project.id, 'not-a-uuid'], ctx.user.id)).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('several project ids in the traces, spans and conversations routes', () => {
  let app: any;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let mine2: { id: string };
  let foreign: { id: string };
  let token: string;

  beforeEach(async () => {
    if (!app) {
      app = await build();
      await app.ready();
    }
    ctx = await createTestContext();
    mine2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const otherOrg = await createTestOrganization();
    foreign = await createTestProject({ organizationId: otherOrg.id });
    token = await createSession(ctx.user.id);
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  const range = () => ({ from: new Date(Date.now() - 3600_000).toISOString(), to: new Date(Date.now() + 3600_000).toISOString() });
  const paths = [
    '/api/v1/traces',
    '/api/v1/traces/facets',
    '/api/v1/traces/volume',
    '/api/v1/spans',
    '/api/v1/spans/aggregate',
    '/api/v1/spans/conversations',
  ];
  // Each route takes its own extra parameters and refuses the others.
  const q = (projectId: string, path = '') => ({
    projectId,
    ...range(),
    ...(path.endsWith('/aggregate') ? { groupBy: 'service' } : {}),
    ...(path.endsWith('/volume') ? { bucketSeconds: 60 } : {}),
  });

  // Every route checks access for each id and reads all of them; a denied id is a 403.
  it('serves the projects of the user as a CSV on every route', async () => {
    for (const path of paths) {
      const res = await request(app.server).get(path).query(q(`${ctx.project.id},${mine2.id}`, path) as any).set('Authorization', `Bearer ${token}`);
      // Every route reads all the projects of the list (conversations: one conversation per id across them).
      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
    }
  });

  it('refuses with 403 when any id is foreign, first, last or in the middle', async () => {
    const lists = [
      `${foreign.id},${ctx.project.id},${mine2.id}`,
      `${ctx.project.id},${foreign.id},${mine2.id}`,
      `${ctx.project.id},${mine2.id},${foreign.id}`,
      `${ctx.project.id},${UNKNOWN}`,
    ];
    for (const path of paths) {
      for (const list of lists) {
        const res = await request(app.server).get(path).query(q(list, path) as any).set('Authorization', `Bearer ${token}`);
        expect(res.status, `${path} ${list}`).toBe(403);
        expect(res.body.error).toBe('Access denied - you do not have access to this project');
      }
    }
  });

  it('runs one access query for the three ids, not one per id', async () => {
    const spy = vi.spyOn(db, 'selectFrom');
    try {
      const res = await request(app.server)
        .get('/api/v1/traces')
        .query(q(`${ctx.project.id},${mine2.id}`) as any)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      const projectReads = spy.mock.calls.filter(([t]) => t === 'projects');
      expect(projectReads).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('still refuses an API key asking for a project that is not its own', async () => {
    const res = await request(app.server)
      .get('/api/v1/traces')
      .query(q(`${ctx.project.id},${mine2.id}`) as any)
      .set('x-api-key', ctx.apiKey.plainKey);
    expect(res.status).toBe(403);
  });
});
