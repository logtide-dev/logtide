import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { createTestContext, createTestSession, createTestUser } from '../../helpers/index.js';

// Saved searches API on the real app: visibility, permissions, validation, audit.

type Role = 'owner' | 'admin' | 'member';

interface Actor {
  id: string;
  name: string;
  token: string;
}

const BASE = '/api/v1/saved-searches';

const baseState = { q: 'level:error timeout', projectIds: [] as string[], range: '24h' };

describe('Saved searches API', () => {
  let app: FastifyInstance;
  let orgId: string;
  let projectId: string;
  let apiKey: string;
  let owner: Actor;
  let admin: Actor;
  let memberA: Actor;
  let memberB: Actor;

  async function addMember(organizationId: string, role: Role, name: string): Promise<Actor> {
    const user = await createTestUser({ email: `${role}-${crypto.randomUUID()}@example.com`, name });
    await db
      .insertInto('organization_members')
      .values({ user_id: user.id, organization_id: organizationId, role })
      .execute();
    const session = await createTestSession(user.id);
    return { id: user.id, name, token: session.token };
  }

  function as(actor: Actor) {
    const auth = (r: request.Test) => r.set('Authorization', `Bearer ${actor.token}`);
    return {
      list: (organizationId: string | null = orgId) =>
        auth(request(app.server).get(BASE).query(organizationId ? { organizationId } : {})),
      create: (body: Record<string, unknown>) =>
        auth(request(app.server).post(BASE)).send({ organizationId: orgId, ...body }),
      patch: (id: string, body: Record<string, unknown>, organizationId: string | null = orgId) =>
        auth(request(app.server).patch(`${BASE}/${id}`).query(organizationId ? { organizationId } : {})).send(body),
      remove: (id: string, organizationId: string | null = orgId) =>
        auth(request(app.server).delete(`${BASE}/${id}`).query(organizationId ? { organizationId } : {})),
    };
  }

  async function createAs(actor: Actor, name: string, visibility: 'private' | 'organization' = 'private') {
    const res = await as(actor).create({ name, visibility, state: baseState });
    expect(res.status).toBe(201);
    return res.body.savedSearch as { id: string; name: string; visibility: string; canEdit: boolean };
  }

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    projectId = ctx.project.id;
    apiKey = ctx.apiKey.plainKey;
    const ownerSession = await createTestSession(ctx.user.id);
    owner = { id: ctx.user.id, name: ctx.user.name, token: ownerSession.token };
    admin = await addMember(orgId, 'admin', 'Ada Admin');
    memberA = await addMember(orgId, 'member', 'Alice Member');
    memberB = await addMember(orgId, 'member', 'Bob Member');
  });

  it('creates a private saved search', async () => {
    const state = { ...baseState, projectIds: [projectId], view: 'table', columns: ['region'] };
    const res = await as(memberA).create({ name: '  Checkout errors  ', state });

    expect(res.status).toBe(201);
    const s = res.body.savedSearch;
    expect(s.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(s.organizationId).toBe(orgId);
    expect(s.name).toBe('Checkout errors');
    expect(s.visibility).toBe('private');
    expect(s.canEdit).toBe(true);
    expect(s.createdBy).toBe(memberA.id);
    expect(s.createdByName).toBe('Alice Member');
    expect(s.state).toEqual(state);
    expect(new Date(s.createdAt).toISOString()).toBe(s.createdAt);
    expect(new Date(s.updatedAt).toISOString()).toBe(s.updatedAt);
  });

  it('rejects an invalid query with position', async () => {
    const res = await as(memberA).create({ name: 'Broken', state: { ...baseState, q: '(oops' } });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(Number.isInteger(res.body.position)).toBe(true);
  });

  it('rejects an invalid query on update with position', async () => {
    const s = await createAs(memberA, 'Fine');
    const res = await as(memberA).patch(s.id, { state: { ...baseState, q: 'level:loud' } });

    expect(res.status).toBe(400);
    expect(Number.isInteger(res.body.position)).toBe(true);
  });

  it('rejects projects from another organization', async () => {
    const other = await createTestContext();
    const res = await as(memberA).create({
      name: 'Foreign',
      state: { ...baseState, projectIds: [projectId, other.project.id] },
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Some projects do not belong to this organization');

    const s = await createAs(memberA, 'Mine');
    const patch = await as(memberA).patch(s.id, { state: { ...baseState, projectIds: [other.project.id] } });
    expect(patch.status).toBe(400);
    expect(patch.body.error).toBe('Some projects do not belong to this organization');
  });

  it('rejects an invalid body with validation details', async () => {
    const res = await as(memberA).create({ name: '', state: baseState });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation error');
    expect(Array.isArray(res.body.details)).toBe(true);
  });

  it('lists own private and organization searches only', async () => {
    await createAs(memberA, 'beta private of A');
    await createAs(memberB, 'B private');
    await createAs(memberB, 'Alpha shared by B', 'organization');

    const res = await as(memberA).list();

    expect(res.status).toBe(200);
    expect(res.body.savedSearches.map((s: { name: string }) => s.name)).toEqual([
      'Alpha shared by B',
      'beta private of A',
    ]);
  });

  it('marks canEdit for admins on organization searches', async () => {
    await createAs(memberB, 'Shared', 'organization');

    const asAdmin = await as(admin).list();
    const asOwner = await as(owner).list();
    const asMemberA = await as(memberA).list();

    expect(asAdmin.body.savedSearches).toHaveLength(1);
    expect(asAdmin.body.savedSearches[0].canEdit).toBe(true);
    expect(asOwner.body.savedSearches[0].canEdit).toBe(true);
    expect(asMemberA.body.savedSearches[0].canEdit).toBe(false);
  });

  it('lets the creator rename and change visibility', async () => {
    const s = await createAs(memberA, 'Old name');

    const renamed = await as(memberA).patch(s.id, { name: 'New name' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.savedSearch.name).toBe('New name');

    const shared = await as(memberA).patch(s.id, { visibility: 'organization' });
    expect(shared.status).toBe(200);
    expect(shared.body.savedSearch.visibility).toBe('organization');
    expect(shared.body.savedSearch.canEdit).toBe(true);
  });

  it('replaces the state as a whole on update', async () => {
    const s = await createAs(memberA, 'Stateful');
    const next = { q: 'service:api', projectIds: [projectId] };

    const res = await as(memberA).patch(s.id, { state: next });

    expect(res.status).toBe(200);
    expect(res.body.savedSearch.state).toEqual(next);
  });

  it('lets an admin rename an organization search but not change its visibility', async () => {
    const s = await createAs(memberB, 'Team search', 'organization');

    const renamed = await as(admin).patch(s.id, { name: 'Team search (renamed)' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.savedSearch.name).toBe('Team search (renamed)');
    expect(renamed.body.savedSearch.createdBy).toBe(memberB.id);

    const state = await as(owner).patch(s.id, { state: { ...baseState, q: 'timeout' } });
    expect(state.status).toBe(200);

    const hidden = await as(admin).patch(s.id, { visibility: 'private' });
    expect(hidden.status).toBe(403);
    expect(hidden.body.error).toBe('Only the creator can change visibility');
  });

  it("forbids a member from editing another member's organization search", async () => {
    const s = await createAs(memberB, 'Team search', 'organization');

    const res = await as(memberA).patch(s.id, { name: 'Hijacked' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('You can only edit your own saved searches');

    const del = await as(memberA).remove(s.id);
    expect(del.status).toBe(403);
  });

  it("returns 404 for another member's private search", async () => {
    const s = await createAs(memberB, 'Secret');

    for (const actor of [memberA, admin, owner]) {
      const patch = await as(actor).patch(s.id, { name: 'Peek' });
      expect(patch.status).toBe(404);
      expect(patch.body.error).toBe('Saved search not found');
      const del = await as(actor).remove(s.id);
      expect(del.status).toBe(404);
    }

    const unknown = await as(memberA).patch(crypto.randomUUID(), { name: 'Ghost' });
    expect(unknown.status).toBe(404);
    const notUuid = await as(memberA).remove('not-a-uuid');
    expect(notUuid.status).toBe(404);
  });

  it('deletes as creator and as admin for organization searches', async () => {
    const mine = await createAs(memberA, 'Mine');
    const shared = await createAs(memberB, 'Shared', 'organization');

    const byCreator = await as(memberA).remove(mine.id);
    expect(byCreator.status).toBe(204);
    const byAdmin = await as(admin).remove(shared.id);
    expect(byAdmin.status).toBe(204);

    const rows = await db
      .selectFrom('saved_searches')
      .select('id')
      .where('organization_id', '=', orgId)
      .execute();
    expect(rows).toHaveLength(0);
  });

  it('rejects API key auth', async () => {
    const list = await request(app.server).get(BASE).query({ organizationId: orgId }).set('x-api-key', apiKey);
    expect(list.status).toBe(401);

    const create = await request(app.server)
      .post(BASE)
      .set('x-api-key', apiKey)
      .send({ organizationId: orgId, name: 'Key', state: baseState });
    expect(create.status).toBe(401);
  });

  it('returns 400 without organizationId', async () => {
    const s = await createAs(memberA, 'Mine');

    const list = await as(memberA).list(null);
    expect(list.status).toBe(400);
    expect(list.body.error).toBe('organizationId required');

    const create = await request(app.server)
      .post(BASE)
      .set('Authorization', `Bearer ${memberA.token}`)
      .send({ name: 'No org', state: baseState });
    expect(create.status).toBe(400);
    expect(create.body.error).toBe('organizationId required');

    const patch = await as(memberA).patch(s.id, { name: 'x' }, null);
    expect(patch.status).toBe(400);
    expect(patch.body.error).toBe('organizationId required');

    const del = await as(memberA).remove(s.id, null);
    expect(del.status).toBe(400);
    expect(del.body.error).toBe('organizationId required');
  });

  it('returns 403 for a user outside the organization', async () => {
    const outsider = await createTestContext();
    const outsiderSession = await createTestSession(outsider.user.id);
    const stranger: Actor = { id: outsider.user.id, name: outsider.user.name, token: outsiderSession.token };

    const list = await as(stranger).list();
    expect(list.status).toBe(403);
    expect(list.body.error).toBe('Forbidden');

    const create = await as(stranger).create({ name: 'Intruder', state: baseState });
    expect(create.status).toBe(403);
  });

  it('writes audit rows', async () => {
    const s = await createAs(memberA, 'Audited', 'organization');
    await as(memberA).patch(s.id, { name: 'Audited again' }).expect(200);
    await as(memberA).remove(s.id).expect(204);

    const rows = await db
      .selectFrom('audit_log')
      .select(['action', 'resource_type', 'resource_id', 'metadata', 'user_id'])
      .where('organization_id', '=', orgId)
      .where('resource_type', '=', 'saved_search')
      .orderBy('time', 'asc')
      .execute();

    expect(rows.map((r) => r.action)).toEqual(['search.created', 'search.updated', 'search.deleted']);
    for (const row of rows) {
      expect(row.resource_id).toBe(s.id);
      expect(row.user_id).toBe(memberA.id);
    }
    expect(rows[0].metadata).toEqual({ name: 'Audited', visibility: 'organization', kind: 'logs' });
    expect(rows[1].metadata).toEqual({ name: 'Audited again', visibility: 'organization', kind: 'logs' });
  });

  describe('trace views (kind traces)', () => {
    const viewState = { services: ['checkout', 'cart'], status: 'errors', minDuration: 100, sortBy: 'duration', tab: 'traces' };

    async function createView(actor: Actor, name: string, visibility: 'private' | 'organization' = 'private') {
      const res = await as(actor).create({ name, visibility, kind: 'traces', state: viewState });
      expect(res.status).toBe(201);
      return res.body.savedSearch as { id: string; kind: string; state: unknown };
    }

    it('creates a trace view and returns its kind', async () => {
      const res = await as(memberA).create({ name: 'Slow checkout', kind: 'traces', state: viewState });

      expect(res.status).toBe(201);
      expect(res.body.savedSearch.kind).toBe('traces');
      expect(res.body.savedSearch.state).toEqual(viewState);
    });

    it('returns kind logs for a log search created without kind', async () => {
      const s = await createAs(memberA, 'Plain');
      const row = await db.selectFrom('saved_searches').select('kind').where('id', '=', s.id).executeTakeFirstOrThrow();
      expect(row.kind).toBe('logs');
      const list = await as(memberA).list();
      expect(list.body.savedSearches[0].kind).toBe('logs');
    });

    it('keeps logs and trace views apart in the list', async () => {
      const logs = await createAs(memberA, 'Log search');
      const view = await createView(memberA, 'Trace view');

      const defaultList = await as(memberA).list();
      expect(defaultList.body.savedSearches.map((s: { id: string }) => s.id)).toEqual([logs.id]);

      const logsList = await request(app.server)
        .get(BASE)
        .query({ organizationId: orgId, kind: 'logs' })
        .set('Authorization', `Bearer ${memberA.token}`);
      expect(logsList.body.savedSearches.map((s: { id: string }) => s.id)).toEqual([logs.id]);

      const tracesList = await request(app.server)
        .get(BASE)
        .query({ organizationId: orgId, kind: 'traces' })
        .set('Authorization', `Bearer ${memberA.token}`);
      expect(tracesList.status).toBe(200);
      expect(tracesList.body.savedSearches.map((s: { id: string }) => s.id)).toEqual([view.id]);
    });

    it('hides private views of another user and shows organization ones', async () => {
      await createView(memberB, 'B private view');
      const shared = await createView(memberB, 'B shared view', 'organization');

      const res = await request(app.server)
        .get(BASE)
        .query({ organizationId: orgId, kind: 'traces' })
        .set('Authorization', `Bearer ${memberA.token}`);

      expect(res.status).toBe(200);
      expect(res.body.savedSearches.map((s: { id: string }) => s.id)).toEqual([shared.id]);
    });

    it('rejects an unknown kind filter', async () => {
      const res = await request(app.server)
        .get(BASE)
        .query({ organizationId: orgId, kind: 'metrics' })
        .set('Authorization', `Bearer ${memberA.token}`);
      expect(res.status).toBe(400);
    });

    it('rejects a free text attr with position', async () => {
      const res = await as(memberA).create({
        name: 'Bad attr',
        kind: 'traces',
        state: { ...viewState, attr: 'free text' },
      });

      expect(res.status).toBe(400);
      expect(typeof res.body.error).toBe('string');
      expect(Number.isInteger(res.body.position)).toBe(true);
    });

    it('accepts a valid attr', async () => {
      const res = await as(memberA).create({
        name: 'Good attr',
        kind: 'traces',
        state: { ...viewState, attr: 'http.status_code:500' },
      });
      expect(res.status).toBe(201);
    });

    it('rejects a logs shaped state for a traces create', async () => {
      const res = await as(memberA).create({ name: 'Mixed', kind: 'traces', state: baseState });
      expect(res.status).toBe(400);
    });

    it('validates a patch against the stored kind', async () => {
      const view = await createView(memberA, 'View');
      const bad = await as(memberA).patch(view.id, { state: baseState });
      expect(bad.status).toBe(400);

      const ok = await as(memberA).patch(view.id, { state: { services: ['api'] } });
      expect(ok.status).toBe(200);
      expect(ok.body.savedSearch.kind).toBe('traces');
      expect(ok.body.savedSearch.state).toEqual({ services: ['api'] });

      const log = await createAs(memberA, 'Log');
      const badLog = await as(memberA).patch(log.id, { state: { services: ['api'] } });
      expect(badLog.status).toBe(400);
    });

    it("returns 404 when a member patches another member's private view", async () => {
      const view = await createView(memberA, 'A private view');
      const res = await as(memberB).patch(view.id, { state: { services: ['api'] } });
      expect(res.status).toBe(404);
    });

    it('rejects a bad attr on patch with position', async () => {
      const view = await createView(memberA, 'View');
      const res = await as(memberA).patch(view.id, { state: { attr: 'free text' } });
      expect(res.status).toBe(400);
      expect(Number.isInteger(res.body.position)).toBe(true);
    });

    it('counts logs and trace views together against max_per_org', async () => {
      await db
        .insertInto('organization_entitlements')
        .values({ organization_id: orgId, capability: 'saved_searches.max_per_org', enabled: null, limit_value: 2 })
        .execute();
      const { capabilities } = await import('../../../capabilities/index.js');
      capabilities.invalidate(orgId);

      await createAs(memberA, 'Log one');
      await createView(memberA, 'View one');
      const res = await as(memberA).create({ name: 'View two', kind: 'traces', state: viewState });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('capability.saved_searches.max_per_org.limit_reached');
    });

    it('is invisible to another organization (404)', async () => {
      const view = await createView(owner, 'Org view', 'organization');
      const other = await createTestContext();
      const otherSession = await createTestSession(other.user.id);
      const stranger: Actor = { id: other.user.id, name: other.user.name, token: otherSession.token };

      const patch = await as(stranger).patch(view.id, { name: 'Taken' }, other.organization.id);
      expect(patch.status).toBe(404);
      const del = await as(stranger).remove(view.id, other.organization.id);
      expect(del.status).toBe(404);
      const list = await request(app.server)
        .get(BASE)
        .query({ organizationId: other.organization.id, kind: 'traces' })
        .set('Authorization', `Bearer ${stranger.token}`);
      expect(list.body.savedSearches).toEqual([]);
      const read = await request(app.server)
        .get(BASE)
        .query({ organizationId: orgId, kind: 'traces' })
        .set('Authorization', `Bearer ${stranger.token}`);
      expect(read.status).toBe(403);
    });

    it('records the kind in the audit rows', async () => {
      const view = await createView(memberA, 'Audited view');
      await as(memberA).patch(view.id, { name: 'Audited view 2' }).expect(200);
      await as(memberA).remove(view.id).expect(204);

      const rows = await db
        .selectFrom('audit_log')
        .select(['action', 'metadata'])
        .where('organization_id', '=', orgId)
        .where('resource_type', '=', 'saved_search')
        .orderBy('time', 'asc')
        .execute();
      expect(rows.map((r) => r.action)).toEqual(['search.created', 'search.updated', 'search.deleted']);
      for (const row of rows) expect((row.metadata as { kind: string }).kind).toBe('traces');
    });
  });
});
