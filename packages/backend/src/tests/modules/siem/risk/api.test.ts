/** The pages' view of the score: who sees what, who changes what, and isolation. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../../server.js';
import { db } from '../../../../database/index.js';
import { createTestSession } from '../../../helpers/auth.js';
import { createTestProject, createTestUser } from '../../../helpers/factories.js';
import { addOrgMember } from '../../incidents/fixtures.js';
import { DAY, quietConsole, setup, times, type Setup } from '../grouping/helpers.js';
import { batch, enable, IP, riskIncidents } from './helpers.js';

describe('risk score API', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  async function client(userId: string) {
    const { token } = await createTestSession(userId);
    return async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
      return { status: res.statusCode, body: res.body ? res.json() : null };
    };
  }

  async function people(s: Setup) {
    const [member, admin] = [await createTestUser(), await createTestUser()];
    await addOrgMember(s.orgId, member.id, 'member');
    await addOrgMember(s.orgId, admin.id, 'admin');
    return { owner: await client(s.user.id), admin: await client(admin.id), member: await client(member.id) };
  }

  const base = '/api/v1/siem/risk';
  const q = (s: Setup, extra: Record<string, string> = {}) => new URLSearchParams({ organizationId: s.orgId, ...extra }).toString();
  const entityUrl = (s: Setup, type: string, value: string) => `${base}/entity?${q(s, { projectId: s.projectId, type, value })}`;
  const hits = async (s: Setup, n: number, metadata: Record<string, unknown>) => {
    const rules = [];
    for (let i = 0; i < n; i++) rules.push(await s.rule('low'));
    return batch(s, times(n, (i) => ({ rule: rules[i], metadata })));
  };
  const actions = async (s: Setup) =>
    (await db.selectFrom('audit_log').select('action').where('organization_id', '=', s.orgId).where('action', 'like', 'risk.%').execute()).map((r) => r.action);

  it('users are scored only once an owner turns it on, and turning it off deletes what was derived', async () => {
    const s = await setup();
    const { owner, admin, member } = await people(s);
    expect((await member('PUT', `${base}/settings`, { organizationId: s.orgId, entitiesEnabled: true })).status).toBe(403);
    expect((await admin('PUT', `${base}/settings`, { organizationId: s.orgId, usersEnabled: true })).status).toBe(403);
    const entities = await admin('PUT', `${base}/settings`, { organizationId: s.orgId, entitiesEnabled: true });
    expect(entities.body).toMatchObject({ entitiesEnabled: true, usersEnabled: false, entitiesCountingFrom: expect.any(String) });
    await hits(s, 20, { user: 'Mario', host: 'web-1' });
    expect((await owner('GET', `${base}/entities?${q(s)}`)).body.entities.map((e: any) => e.type)).toEqual(['host']);
    expect((await owner('GET', entityUrl(s, 'user', 'mario'))).status).toBe(404);

    const users = await owner('PUT', `${base}/settings`, { organizationId: s.orgId, usersEnabled: true });
    expect(users.body).toMatchObject({ usersEnabled: true, usersCountingFrom: expect.any(String), canChangeUsers: true });
    // Nothing recorded before counts.
    expect((await owner('GET', entityUrl(s, 'user', 'mario'))).body.entity.score).toBe(0);
    await hits(s, 20, { user: 'Mario' });
    expect((await admin('GET', entityUrl(s, 'user', 'mario'))).body.entity.score).toBe(120);
    expect((await member('GET', entityUrl(s, 'user', 'mario'))).status).toBe(403);
    expect((await member('GET', `${base}/entities?${q(s, { type: 'user' })}`)).body).toEqual({ entities: [], total: 0, truncated: false, readFrom: null });
    expect((await owner('GET', `${base}/entities?${q(s, { type: 'user' })}`)).body.total).toBe(1);
    expect((await admin('POST', `${base}/reset`, { organizationId: s.orgId, projectId: s.projectId, type: 'user', value: 'mario', reason: 'checked' })).status).toBe(200);

    await owner('PUT', `${base}/settings`, { organizationId: s.orgId, usersEnabled: false });
    const resets = await db.selectFrom('entity_risk_resets').selectAll().where('organization_id', '=', s.orgId).execute();
    expect(resets).toEqual([]);
    const keys = await db.selectFrom('incident_grouping_keys').select('grouping_key').where('organization_id', '=', s.orgId).execute();
    expect(keys.filter((k) => k.grouping_key.startsWith('risk:user:'))).toEqual([]);
    expect((await owner('GET', entityUrl(s, 'user', 'mario'))).status).toBe(404);
    expect(await actions(s)).toEqual(expect.arrayContaining(['risk.enabled', 'risk.users_enabled', 'risk.users_disabled', 'risk.reset']));
  });

  it('lists entities, and the contributions add up exactly to the score', async () => {
    const s = await setup();
    const { member } = await people(s);
    await enable(s);
    const rules = [await s.rule('medium'), await s.rule('low'), await s.rule('high')];
    for (let i = 0; i < 6; i++) await batch(s, [{ rule: rules[i % 3], ip: IP }], { ago: i * 3.5 * 3_600_000 });
    await batch(s, [{ rule: rules[1], metadata: { host: 'web-1' } }]);
    const list = await member('GET', `${base}/entities?${q(s)}`);
    expect(list.body.total).toBe(2);
    expect(list.body.entities[0]).toMatchObject({ type: 'ip', value: IP, projectId: s.projectId, threshold: 100, detections: 6 });
    expect(list.body.entities[0].score).toBeGreaterThan(list.body.entities[1].score);
    const { entity } = (await member('GET', `${entityUrl(s, 'ip', IP)}&limit=2`)).body;
    expect(entity.score).toBe(list.body.entities[0].score);
    expect(entity.contributions).toHaveLength(2);
    expect(entity.otherContributions).toBe(4);
    expect(entity.contributions.reduce((sum: number, c: any) => sum + c.points, entity.otherPoints)).toBe(entity.score);
    expect(entity.history).toHaveLength(29);
    expect(entity.history.at(-1).score).toBe(entity.score);
    expect(entity.history[0].score).toBe(0);
  });

  it('groups set thresholds and exclusions; a reset needs a reason', async () => {
    const s = await setup();
    const { owner, admin, member } = await people(s);
    await enable(s);
    const group = { organizationId: s.orgId, name: 'Admins', entityType: 'host', members: ['ADMIN-*'], threshold: 50 };
    expect((await member('POST', `${base}/groups`, group)).status).toBe(403);
    expect((await admin('POST', `${base}/groups`, { ...group, threshold: null })).status).toBe(400);
    expect((await admin('POST', `${base}/groups`, { ...group, entityType: 'ip', members: ['nonsense'] })).status).toBe(400);
    const made = await admin('POST', `${base}/groups`, group);
    expect(made.status).toBe(201);
    await admin('POST', `${base}/groups`, { organizationId: s.orgId, name: 'Scanners', entityType: 'ip', members: ['81.2.69.0/24'], excluded: true });
    await hits(s, 9, { host: 'admin-1' });
    await hits(s, 20, { client_ip: IP });
    const incidents = await riskIncidents(s.orgId);
    expect(incidents.map((i) => i.title)).toEqual(['High risk host: admin-1']);
    expect((await owner('GET', `${base}/entities?${q(s)}`)).body.entities.map((e: any) => e.value)).toEqual(['admin-1']);
    const all = await owner('GET', `${base}/entities?${q(s, { includeExcluded: 'true' })}`);
    expect(all.body.entities.find((e: any) => e.value === IP)).toMatchObject({ excluded: true });

    const reset = { organizationId: s.orgId, projectId: s.projectId, type: 'host', value: 'admin-1' };
    expect((await admin('POST', `${base}/reset`, reset)).status).toBe(400);
    expect((await member('POST', `${base}/reset`, { ...reset, reason: 'x' })).status).toBe(403);
    expect((await admin('POST', `${base}/reset`, { ...reset, reason: 'Planned test' })).status).toBe(200);
    const { entity } = (await owner('GET', entityUrl(s, 'host', 'admin-1'))).body;
    expect(entity).toMatchObject({ score: 0, threshold: 50, resets: [{ reason: 'Planned test' }] });

    const id = made.body.group.id;
    expect((await admin('PUT', `${base}/groups/${id}`, { ...group, threshold: 80 })).body.group.threshold).toBe(80);
    expect((await admin('DELETE', `${base}/groups/${id}?${q(s)}`)).status).toBe(200);
    expect((await admin('GET', `${base}/groups?${q(s)}`)).body.groups).toHaveLength(1);
  });

  it('limits the wildcards of a member, and the groups of an organization', async () => {
    const s = await setup();
    const { admin } = await people(s);
    const group = { organizationId: s.orgId, name: 'G', entityType: 'host', members: ['a*b*c*d*e*f'], threshold: 50 };
    expect((await admin('POST', `${base}/groups`, group)).status).toBe(201);
    const many = await admin('POST', `${base}/groups`, { ...group, members: ['******'] });
    expect(many.status).toBe(400);
    expect(JSON.stringify(many.body)).toContain('At most 5 * in one member');
    await db
      .insertInto('entity_groups')
      .values(times(99, (i) => ({ organization_id: s.orgId, name: `g${i}`, entity_type: 'host' as const, members: ['x'], threshold: 5 })))
      .execute();
    expect((await admin('POST', `${base}/groups`, group)).body.error).toBe('At most 100 groups');
  });

  it('keeps organizations and projects apart', async () => {
    const s = await setup();
    const other = await setup();
    await enable(s);
    await enable(other);
    const { owner } = await people(s);
    const stranger = await client(other.user.id);
    await hits(s, 20, { host: 'web-1' });
    const group = { organizationId: s.orgId, name: 'Mine', entityType: 'host', members: ['web-1'], threshold: 500 };
    const made = (await owner('POST', `${base}/groups`, group)).body.group;

    expect((await stranger('GET', `${base}/entities?${q(s)}`)).status).toBe(403);
    expect((await stranger('GET', entityUrl(s, 'host', 'web-1'))).status).toBe(403);
    expect((await stranger('GET', `${base}/groups?${q(s)}`)).status).toBe(403);
    expect((await stranger('GET', `${base}/settings?${q(s)}`)).status).toBe(403);
    expect((await stranger('POST', `${base}/reset`, { organizationId: s.orgId, type: 'host', value: 'web-1', reason: 'x' })).status).toBe(403);
    // Its own organization with somebody else's ids finds nothing.
    expect((await stranger('GET', `${base}/entities?${q(other, { projectId: s.projectId })}`)).body.total).toBe(0);
    expect((await stranger('GET', `${base}/entity?${q(other, { projectId: s.projectId, type: 'host', value: 'web-1' })}`)).body.entity)
      .toMatchObject({ score: 0, threshold: 100, incidents: [], resets: [] });
    expect((await stranger('PUT', `${base}/groups/${made.id}`, { ...group, organizationId: other.orgId })).status).toBe(404);
    expect((await stranger('DELETE', `${base}/groups/${made.id}?${q(other)}`)).status).toBe(404);
    expect((await stranger('POST', `${base}/reset`, { organizationId: other.orgId, projectId: s.projectId, type: 'host', value: 'web-1', reason: 'x' })).status).toBe(404);

    // The same name in another project of the organization is another entity.
    const second = await createTestProject({ organizationId: s.orgId, userId: s.user.id });
    const list = await owner('GET', `${base}/entities?${q(s, { projectId: second.id })}`);
    expect(list.body.total).toBe(0);
  });

  it('goes with the project and with the organization', async () => {
    const s = await setup();
    const { owner } = await people(s);
    await enable(s);
    await hits(s, 20, { host: 'web-1' });
    await owner('POST', `${base}/reset`, { organizationId: s.orgId, projectId: s.projectId, type: 'host', value: 'web-1', reason: 'x' });
    await owner('POST', `${base}/groups`, { organizationId: s.orgId, name: 'G', entityType: 'host', members: ['a'], threshold: 5 });
    const count = async (table: 'entity_risk_resets' | 'entity_groups' | 'organization_detection_settings' | 'incident_grouping_keys') =>
      (await db.selectFrom(table).selectAll().where('organization_id', '=', s.orgId).execute()).length;
    await db.deleteFrom('projects').where('id', '=', s.projectId).execute();
    expect(await count('entity_risk_resets')).toBe(0);
    expect(await count('incident_grouping_keys')).toBe(0);
    await db.deleteFrom('organizations').where('id', '=', s.orgId).execute();
    expect(await count('entity_groups')).toBe(0);
    expect(await count('organization_detection_settings')).toBe(0);
  });
});
