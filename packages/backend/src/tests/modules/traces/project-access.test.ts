import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { createTestContext, createTestUser, createTestOrganization, createTestProject } from '../../helpers/index.js';
import { verifyProjectAccess, verifyProjectsAccess } from '../../../modules/auth/verify-project-access.js';

const DAY = 24 * 3600_000;
const UNKNOWN = '00000000-0000-4000-8000-00000000dead';

async function createSession(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.insertInto('sessions').values({ user_id: userId, token, expires_at: new Date(Date.now() + DAY) }).execute();
  return token;
}

/** What the old loop answered: ask one id at a time, stop at the first denied. */
async function viaLoop(ids: string[], userId: string): Promise<boolean> {
  for (const id of ids) if (!(await verifyProjectAccess(id, userId))) return false;
  return true;
}

describe('verifyProjectsAccess', () => {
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

  it('is true when the user may see every id', async () => {
    expect(await verifyProjectsAccess([ctx.project.id, mine2.id], ctx.user.id)).toBe(true);
  });

  it('is false when one id is a foreign project, wherever it stands in the list', async () => {
    expect(await verifyProjectsAccess([foreign.id, ctx.project.id], ctx.user.id)).toBe(false);
    expect(await verifyProjectsAccess([ctx.project.id, foreign.id, mine2.id], ctx.user.id)).toBe(false);
    expect(await verifyProjectsAccess([ctx.project.id, mine2.id, foreign.id], ctx.user.id)).toBe(false);
  });

  it('is false for an unknown id, alone or among allowed ones', async () => {
    expect(await verifyProjectsAccess([UNKNOWN], ctx.user.id)).toBe(false);
    expect(await verifyProjectsAccess([ctx.project.id, UNKNOWN], ctx.user.id)).toBe(false);
  });

  it('is false for a user that belongs to no organization of the projects', async () => {
    const stranger = await createTestUser({ email: `stranger-${crypto.randomUUID()}@example.com` });
    expect(await verifyProjectsAccess([ctx.project.id], stranger.id)).toBe(false);
    expect(await verifyProjectsAccess([ctx.project.id, mine2.id], stranger.id)).toBe(false);
  });

  it('follows a member that is not the owner, and loses access when removed', async () => {
    const member = await createTestUser({ email: `member-${crypto.randomUUID()}@example.com` });
    expect(await verifyProjectsAccess([ctx.project.id, mine2.id], member.id)).toBe(false);
    await db.insertInto('organization_members').values({ user_id: member.id, organization_id: ctx.organization.id, role: 'member' }).execute();
    expect(await verifyProjectsAccess([ctx.project.id, mine2.id], member.id)).toBe(true);
    await db.deleteFrom('organization_members').where('user_id', '=', member.id).execute();
    expect(await verifyProjectsAccess([ctx.project.id, mine2.id], member.id)).toBe(false);
  });

  it('answers like verifyProjectAccess for a project with deleted_at set (the check never looked at it)', async () => {
    const single = await verifyProjectAccess(deleted.id, ctx.user.id);
    expect(await verifyProjectsAccess([deleted.id], ctx.user.id)).toBe(single);
    expect(await verifyProjectsAccess([ctx.project.id, deleted.id], ctx.user.id)).toBe(single);
  });

  it('accepts a repeated id and an uppercase id like the loop', async () => {
    const upper = ctx.project.id.toUpperCase();
    expect(await verifyProjectsAccess([ctx.project.id, ctx.project.id], ctx.user.id)).toBe(true);
    expect(await verifyProjectsAccess([upper], ctx.user.id)).toBe(await viaLoop([upper], ctx.user.id));
    expect(await verifyProjectsAccess([upper, foreign.id], ctx.user.id)).toBe(false);
  });

  it('gives the loop answer for every mix of allowed, foreign, deleted and unknown ids and both users', async () => {
    const pool = [ctx.project.id, mine2.id, foreign.id, deleted.id, UNKNOWN];
    const stranger = await createTestUser({ email: `s2-${crypto.randomUUID()}@example.com` });
    for (const user of [ctx.user.id, stranger.id]) {
      for (const a of pool) {
        expect(await verifyProjectsAccess([a], user)).toBe(await viaLoop([a], user));
        for (const b of pool) {
          expect(await verifyProjectsAccess([a, b], user)).toBe(await viaLoop([a, b], user));
          for (const c of pool) {
            expect(await verifyProjectsAccess([a, b, c], user)).toBe(await viaLoop([a, b, c], user));
          }
        }
      }
    }
  });

  it('reads once for a list of well-formed ids', async () => {
    const spy = vi.spyOn(db, 'selectFrom');
    try {
      await verifyProjectsAccess([ctx.project.id, mine2.id, foreign.id, UNKNOWN], ctx.user.id);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the database error of a malformed id, and the denial of an id before it', async () => {
    await expect(verifyProjectsAccess(['not-a-uuid'], ctx.user.id)).rejects.toThrow();
    await expect(verifyProjectsAccess([ctx.project.id, 'not-a-uuid'], ctx.user.id)).rejects.toThrow();
    // the loop stopped at the denied id and never sent the malformed one
    expect(await verifyProjectsAccess([foreign.id, 'not-a-uuid'], ctx.user.id)).toBe(false);
    expect(await viaLoop([foreign.id, 'not-a-uuid'], ctx.user.id)).toBe(false);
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

  // Span routes check access for every id, then take one project only: a list of allowed ids is a 400, a denied one a 403.
  it('serves the projects of the user as a CSV (traces) or asks for one project (spans)', async () => {
    for (const path of paths) {
      const res = await request(app.server).get(path).query(q(`${ctx.project.id},${mine2.id}`, path) as any).set('Authorization', `Bearer ${token}`);
      // Conversations read every project of the list too (one conversation per id across them).
      const traces = path.startsWith('/api/v1/traces') || path === '/api/v1/spans/conversations';
      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(traces ? 200 : 400);
      if (!traces) expect(res.body.error).toBe('Span queries take one project');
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
