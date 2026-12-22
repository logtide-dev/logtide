import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import { groupDetections } from '../../../modules/siem/grouping/group.js';
import { sigmaExceptionsService } from '../../../modules/sigma/exceptions-service.js';
import { createTestSession } from '../../helpers/auth.js';
import { createTestUser } from '../../helpers/factories.js';
import { addOrgMember, createTestMonitor, insertIncident } from '../incidents/fixtures.js';
import { detectionsOf, incidentsOf, invariants, quietConsole, record, setup, times, type Hit, type Setup } from './grouping/helpers.js';

const IP = '81.2.69.160';

describe('analyst API', () => {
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
    return async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
      return { status: res.statusCode, body: res.body ? res.json() : null };
    };
  }

  /** The owner of the organization, a plain member and somebody else's owner. */
  async function people(s: Setup) {
    const user = await createTestUser();
    await addOrgMember(s.orgId, user.id, 'member');
    const stranger = await setup();
    return { owner: await client(s.user.id), member: await client(user.id), stranger: await client(stranger.user.id), strangerOrg: stranger };
  }

  async function group(s: Setup, hits: Hit[]) {
    const ids = await record(s, hits);
    await groupDetections(ids, s.orgId);
    return ids;
  }

  describe('create and add', () => {
    it('a member creates an incident from detections and the attacker follows it', async () => {
      const s = await setup();
      const { member } = await people(s);
      const rule = await s.rule('medium', 'Port scan');
      const ids = await group(s, times(2, () => ({ rule, ip: IP })));
      const created = await member('POST', '/api/v1/incidents', { organizationId: s.orgId, detectionEventIds: ids });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        title: `Suspicious activity from ${IP}`, severity: 'medium', source: 'sigma', detectionCount: 2,
        projectId: s.projectId, severitySetByHand: false,
      });
      await group(s, [{ rule: await s.rule('low'), ip: IP }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3]);
      expect(await invariants(s.orgId, 3)).toEqual([]);
    });

    it('keeps what the analyst writes', async () => {
      const s = await setup();
      const { owner } = await people(s);
      const ids = await group(s, [{ rule: await s.rule('medium'), ip: IP }]);
      const { body } = await owner('POST', '/api/v1/siem/incidents', {
        organizationId: s.orgId, detectionEventIds: ids, title: 'Mine', description: 'why', severity: 'low',
      });
      expect(body).toMatchObject({ title: 'Mine', description: 'why', severity: 'low', severitySetByHand: true });
      await group(s, [{ rule: await s.rule('critical'), ip: IP }]);
      expect(await incidentsService.getItem(body.id, s.orgId)).toMatchObject({ severity: 'low', description: 'why', detectionCount: 2 });
    });

    it('detections of an open incident move only when asked to', async () => {
      const s = await setup();
      const { member } = await people(s);
      const rule = await s.rule('critical');
      const mine = await group(s, times(4, () => ({ rule, ip: IP })));
      const [first] = await incidentsOf(s.orgId);
      const refused = await member('POST', '/api/v1/incidents', { organizationId: s.orgId, detectionEventIds: mine.slice(0, 1) });
      expect(refused).toMatchObject({ status: 409, body: { code: 'already_in_incident', incidents: [{ id: first.id, title: first.title }] } });
      const moved = await member('POST', '/api/v1/incidents', { organizationId: s.orgId, detectionEventIds: mine.slice(0, 1), move: true });
      expect(moved.status).toBe(201);
      await group(s, [{ rule, ip: IP }]);
      expect(await incidentsService.getItem(moved.body.id, s.orgId)).toMatchObject({ detectionCount: 2 });
      expect(await incidentsService.getItem(first.id, s.orgId)).toMatchObject({ detectionCount: 3 });
      expect(await invariants(s.orgId, 5)).toEqual([]);
    });

    it('a row of the grouped list stands for all its detections', async () => {
      const s = await setup();
      const { member } = await people(s);
      const [a, b] = [await s.rule('low', 'A'), await s.rule('low', 'B')];
      await group(s, [...times(700, () => ({ rule: a, ip: IP })), ...times(3, () => ({ rule: b, ip: IP }))]);
      const list = await member('GET', `/api/v1/siem/detections/groups?organizationId=${s.orgId}&withoutIncident=true`);
      expect(list.body.total).toBe(2);
      const row = list.body.groups.find((g: any) => g.ruleTitle === 'A');
      expect(row).toMatchObject({ count: 700, entity: { type: 'ip', value: IP }, service: 'api', severity: 'low', incidentId: null });
      const target = await member('POST', '/api/v1/incidents', { organizationId: s.orgId, title: 'By hand', severity: 'high' });
      expect(target.body).toMatchObject({ source: 'manual', detectionCount: 0 });
      const added = await member('POST', `/api/v1/incidents/${target.body.id}/detections`, { organizationId: s.orgId, detectionGroups: [row] });
      expect(added).toMatchObject({ status: 200, body: { added: 700, incident: { detectionCount: 700, source: 'sigma', severity: 'high' } } });
      const again = await member('POST', `/api/v1/incidents/${target.body.id}/detections`, {
        organizationId: s.orgId, detectionEventIds: [(await detectionsOf(s.orgId)).find((d) => d.sigma_rule_id === a.id)!.id],
      });
      expect(again.body.added).toBe(0);
      expect(await invariants(s.orgId, 703)).toEqual([]);
    });

    it('takes old detections without a state, and refuses incidents of other sources', async () => {
      const s = await setup();
      const { member } = await people(s);
      const rule = await s.rule('high');
      const { id } = await db
        .insertInto('detection_events')
        .values({
          time: new Date(Date.now() - 86_400_000), organization_id: s.orgId, project_id: s.projectId, sigma_rule_id: rule.id,
          log_id: crypto.randomUUID(), severity: 'high', rule_title: 'old', service: 'api', log_level: 'error', log_message: 'x',
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      expect((await member('POST', '/api/v1/incidents', { organizationId: s.orgId, detectionEventIds: [id] })).status).toBe(201);
      const monitor = await createTestMonitor({ organizationId: s.orgId, projectId: s.projectId });
      const uptime = await insertIncident({ organizationId: s.orgId, source: 'monitor', monitorId: monitor.id });
      const refused = await member('POST', `/api/v1/incidents/${uptime.id}/detections`, { organizationId: s.orgId, detectionEventIds: [id], move: true });
      expect(refused).toMatchObject({ status: 409, body: { code: 'invalid_source' } });
      const merge = await member('POST', `/api/v1/incidents/${uptime.id}/merge`, {
        organizationId: s.orgId, otherIncidentId: (await incidentsOf(s.orgId)).find((i) => i.source === 'sigma')!.id,
      });
      expect(merge).toMatchObject({ status: 409, body: { code: 'invalid_source' } });
      expect(await invariants(s.orgId, 1)).toEqual([]);
    });
  });

  it('merges into the older one, with comments, and leaves a reference', async () => {
    const s = await setup();
    const { member } = await people(s);
    const rule = await s.rule('critical');
    await group(s, [{ rule, ip: IP }]);
    await group(s, times(2, () => ({ rule, ip: '81.2.69.161' })));
    const [older, newer] = await incidentsOf(s.orgId);
    await member('POST', `/api/v1/incidents/${newer.id}/comments`, { organizationId: s.orgId, comment: 'same person' });
    const merged = await member('POST', `/api/v1/incidents/${newer.id}/merge`, { organizationId: s.orgId, otherIncidentId: older.id });
    expect(merged).toMatchObject({ status: 200, body: { absorbedIncidentId: newer.id, incident: { id: older.id, detectionCount: 3 } } });

    const gone = await member('GET', `/api/v1/incidents/${newer.id}?organizationId=${s.orgId}`);
    expect(gone.body).toMatchObject({ incident: { status: 'resolved', mergedIntoIncidentId: older.id, detectionCount: 0 }, comments: [] });
    const kept = await member('GET', `/api/v1/incidents/${older.id}?organizationId=${s.orgId}`);
    expect(kept.body.comments.map((c: any) => c.comment)).toEqual(['same person']);
    expect(kept.body.history[0]).toMatchObject({ action: 'merged', metadata: { absorbedIncidentId: newer.id } });

    await group(s, [{ rule, ip: '81.2.69.161' }]);
    expect(await incidentsService.getItem(older.id, s.orgId)).toMatchObject({ detectionCount: 4 });
    for (const [method, url, body] of [
      ['PATCH', '', { status: 'open' }], ['POST', '/merge', { otherIncidentId: older.id }],
      ['POST', '/detections', { detectionEventIds: [(await detectionsOf(s.orgId))[0].id], move: true }],
    ] as const) {
      const res = await member(method, `/api/v1/incidents/${newer.id}${url}`, { organizationId: s.orgId, ...body });
      expect(res).toMatchObject({ status: 409, body: { code: 'merged', mergedIntoIncidentId: older.id } });
    }
    expect(await invariants(s.orgId, 4)).toEqual([]);
  });

  it('reopening with a busy key proposes the merge, which then reopens the older one', async () => {
    const s = await setup();
    const { member } = await people(s);
    const rule = await s.rule('critical');
    await group(s, [{ rule, ip: IP }]);
    const [old] = await incidentsOf(s.orgId);
    await member('PATCH', `/api/v1/incidents/${old.id}`, { organizationId: s.orgId, status: 'resolved' });
    await group(s, [{ rule, ip: IP }]);
    const next = (await incidentsOf(s.orgId)).find((i) => i.id !== old.id)!;
    const refused = await member('PATCH', `/api/v1/incidents/${old.id}`, { organizationId: s.orgId, status: 'open' });
    expect(refused).toMatchObject({ status: 409, body: { code: 'key_in_use', conflictingIncident: { id: next.id, title: next.title } } });
    const merged = await member('POST', `/api/v1/incidents/${old.id}/merge`, { organizationId: s.orgId, otherIncidentId: next.id });
    expect(merged.body.incident).toMatchObject({ id: old.id, status: 'open', detectionCount: 2, resolvedAt: null });
    await group(s, [{ rule, ip: IP }]);
    expect(await incidentsService.getItem(old.id, s.orgId)).toMatchObject({ detectionCount: 3 });

    // Once the newer one is closed too, the older can be reopened and takes the attacker back.
    const t = await setup();
    const other = await t.rule('critical');
    for (let i = 0; i < 2; i++) {
      await group(t, [{ rule: other, ip: IP }]);
      for (const x of await incidentsOf(t.orgId)) if (x.status === 'open') await incidentsService.update(x.id, t.orgId, { status: 'resolved' }, t.user.id);
    }
    const [first] = await incidentsOf(t.orgId);
    await incidentsService.update(first.id, t.orgId, { status: 'investigating' }, t.user.id);
    await group(t, [{ rule: other, ip: IP }]);
    expect(await incidentsOf(t.orgId)).toHaveLength(2);
    expect(await incidentsService.getItem(first.id, t.orgId)).toMatchObject({ detectionCount: 2 });
  });

  it('the detail holds 50 detections, the rest by page, and counts them all by rule', async () => {
    const s = await setup();
    const { member } = await people(s);
    const [a, b] = [await s.rule('critical', 'Twin'), await s.rule('low', 'Twin')];
    await group(s, [...times(120, () => ({ rule: a, ip: IP, metadata: { user: 'bob' } })), { rule: b, ip: IP, service: 'web' }]);
    const [{ id }] = await incidentsOf(s.orgId);
    await db.deleteFrom('sigma_rules').where('id', '=', b.id).execute();
    const { body } = await member('GET', `/api/v1/incidents/${id}?organizationId=${s.orgId}`);
    expect(body.detections).toHaveLength(50);
    expect(body.detectionSummary).toMatchObject({
      total: 121,
      rules: [{ ruleId: a.id, title: 'Twin', count: 120, deleted: false }, { ruleId: b.id, title: 'Twin', count: 1, deleted: true }],
      services: [{ name: 'api', count: 120 }, { name: 'web', count: 1 }],
      entities: [{ type: 'ip', value: IP, count: 121 }, { type: 'user', value: 'bob', count: 120 }],
    });
    const page = await member('GET', `/api/v1/incidents/${id}/detections?organizationId=${s.orgId}&offset=100&ruleId=${a.id}`);
    expect(page.body.total).toBe(120);
    expect(page.body.detections).toHaveLength(20);
  });

  it('filters detections by rule, entity, service, incident and period', async () => {
    const s = await setup();
    const { member } = await people(s);
    const [a, b] = [await s.rule('critical'), await s.rule('low')];
    await group(s, [{ rule: a, ip: IP, metadata: { user: 'bob' } }, { rule: b, metadata: { user: 'bob' }, service: 'web' }]);
    const get = async (q: string) => (await member('GET', `/api/v1/siem/detections?organizationId=${s.orgId}${q}`)).body;
    expect(await get('')).toMatchObject({ total: 2 });
    expect(await get(`&ruleId=${a.id}`)).toMatchObject({ total: 1 });
    expect(await get('&entityType=user&entityValue=bob')).toMatchObject({ total: 2 });
    expect(await get(`&entityType=ip&entityValue=${IP}`)).toMatchObject({ total: 1 });
    expect(await get('&withoutIncident=true')).toMatchObject({ total: 1, detections: [{ service: 'web', primaryEntity: { type: 'user', value: 'bob' } }] });
    expect(await get('&severity=critical,low&service=web')).toMatchObject({ total: 1 });
    expect(await get(`&to=${new Date(Date.now() - 60_000).toISOString()}`)).toMatchObject({ total: 0 });
    expect((await member('GET', `/api/v1/siem/detections?organizationId=${s.orgId}&severity=loud`)).status).toBe(400);
  });

  it('lists the detections of one row of the grouped list, and pages that stay put', async () => {
    const s = await setup();
    const { member, stranger, strangerOrg } = await people(s);
    const rule = await s.rule('low', 'A');
    await group(s, [...times(3, () => ({ rule, ip: IP })), ...times(2, () => ({ rule, ip: '81.2.69.161' }))]);
    const groups = await member('GET', `/api/v1/siem/detections/groups?organizationId=${s.orgId}`);
    const row = groups.body.groups.find((g: any) => g.entity.value === IP);
    const query = `like=${row.latestDetectionId}&from=${row.from}&to=${new Date(Date.parse(row.to) + 1).toISOString()}`;
    const mine = await member('GET', `/api/v1/siem/detections?organizationId=${s.orgId}&${query}`);
    expect(mine.body.total).toBe(3);
    expect(mine.body.detections.map((d: any) => d.primaryEntity.value)).toEqual([IP, IP, IP]);
    const unknown = await member('GET', `/api/v1/siem/detections?organizationId=${s.orgId}&like=${crypto.randomUUID()}`);
    expect(unknown.body).toEqual({ detections: [], total: 0 });
    const theirs = await stranger('GET', `/api/v1/siem/detections?organizationId=${strangerOrg.orgId}&${query}`);
    expect(theirs.body).toEqual({ detections: [], total: 0 });

    const created = await member('POST', '/api/v1/incidents', { organizationId: s.orgId, detectionGroups: [row] });
    const url = `/api/v1/incidents/${created.body.id}/detections?organizationId=${s.orgId}`;
    expect((await member('GET', url)).body.total).toBe(3);
    const before = new Date(Date.parse(row.from) - 1000).toISOString();
    expect((await member('GET', `${url}&to=${before}`)).body.total).toBe(0);
  });

  describe('false positive', () => {
    async function noisy() {
      const s = await setup();
      const who = await people(s);
      const rule = await s.rule('critical');
      await group(s, times(4, () => ({ rule, ip: IP })));
      await group(s, [{ rule, ip: '81.2.69.1' }]);
      const [{ id }] = await incidentsOf(s.orgId);
      return { s, rule, id, ...who, url: `/api/v1/incidents/${id}/false-positive` };
    }

    it('proposes an exception per rule with an estimate, and changes nothing', async () => {
      const { s, rule, id, member, url } = await noisy();
      const { body } = await member('GET', `${url}?organizationId=${s.orgId}`);
      expect(body.proposals).toEqual([
        expect.objectContaining({
          ruleId: rule.id, count: 4, deleted: false,
          services: [{ name: 'api', count: 4 }], entities: [{ type: 'ip', value: IP, count: 4 }],
          conditions: [{ field: 'entity.ip', operator: 'in', values: [IP] }], noProposal: null,
          estimate: { scanned: 5, excluded: 4, unknown: 0, truncated: false, days: 30 },
        }),
      ]);
      expect((await incidentsService.getItem(id, s.orgId))!.status).toBe('open');
      expect(await sigmaExceptionsService.list(rule.id, s.orgId)).toEqual([]);
    });

    it('proposes the attacker, never a proxy, a private address, a user, a host, a service or a crowd', async () => {
      const cases: [Hit[], object][] = [
        [[{ rule: null as never, metadata: { x_forwarded_for: IP, remote_addr: '10.0.0.1', host: 'web-1' } }], { conditions: [{ field: 'entity.ip', operator: 'in', values: [IP] }], noProposal: null }],
        [[{ rule: null as never, metadata: { username: 'bob', host: 'web-1' } }], { conditions: [], noProposal: 'shared', estimate: null }],
        [[{ rule: null as never, metadata: { remote_addr: '10.0.0.1' } }], { conditions: [], noProposal: 'shared', estimate: null }],
        // Cloudflare, with no header that says who is behind it.
        [[{ rule: null as never, metadata: { remote_addr: '172.68.10.10' } }], { conditions: [], noProposal: 'shared', estimate: null }],
        [[{ rule: null as never, metadata: { host: 'web-1' } }], { conditions: [], noProposal: 'shared', estimate: null }],
        [[{ rule: null as never }], { conditions: [], noProposal: 'shared' }],
        [times(11, (i) => ({ rule: null as never, ip: `81.2.70.${i}`, metadata: { host: 'web-1' } })), { conditions: [], noProposal: 'many' }],
      ];
      for (const [hits, expected] of cases) {
        const s = await setup();
        const { member } = await people(s);
        const rule = await s.rule('critical');
        await group(s, hits.map((h) => ({ ...h, rule })));
        const [{ id }] = await incidentsOf(s.orgId);
        const { body } = await member('GET', `/api/v1/incidents/${id}/false-positive?organizationId=${s.orgId}`);
        expect(body.proposals).toEqual([expect.objectContaining(expected)]);
      }
    });

    it('an exception lasts 30 days unless told otherwise', async () => {
      const { s, rule, owner, url } = await noisy();
      const base = { ruleId: rule.id, conditions: [{ field: 'entity.ip', operator: 'in', values: [IP] }] };
      const soon = new Date(Date.now() + 86_400_000).toISOString();
      const { body } = await owner('POST', url, { organizationId: s.orgId, exceptions: [base, { ...base, expiresAt: null }, { ...base, expiresAt: soon }] });
      const [usual, never, chosen] = body.exceptions.map((e: { expiresAt: string | null }) => e.expiresAt);
      expect(Math.round((Date.parse(usual) - Date.now()) / 86_400_000)).toBe(30);
      expect([never, chosen]).toEqual([null, soon]);
    });

    it('members just mark; owners also create the exceptions, all or none', async () => {
      const { s, rule, id, owner, member, url } = await noisy();
      const exceptions = [{ ruleId: rule.id, conditions: [{ field: 'entity.ip', operator: 'cidr', values: ['81.2.69.0/24'] }], reason: 'ours' }];
      expect((await member('POST', url, { organizationId: s.orgId, exceptions })).status).toBe(403);
      const foreign = [...exceptions, { ...exceptions[0], ruleId: (await (await setup()).rule()).id }];
      expect((await owner('POST', url, { organizationId: s.orgId, exceptions: foreign })).status).toBe(404);
      expect(await sigmaExceptionsService.list(rule.id, s.orgId)).toEqual([]);
      expect((await incidentsService.getItem(id, s.orgId))!.status).toBe('open');

      vi.spyOn(incidentsService, 'update').mockRejectedValueOnce(new Error('no'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      expect((await owner('POST', url, { organizationId: s.orgId, exceptions })).status).toBe(500);
      expect(await sigmaExceptionsService.list(rule.id, s.orgId)).toEqual([]);

      const done = await owner('POST', url, { organizationId: s.orgId, exceptions });
      expect(done).toMatchObject({ status: 200, body: { incident: { status: 'false_positive' }, exceptions: [{ ruleId: rule.id }] } });
      // With an exception in place the key is not silenced: what it lets through still opens.
      expect((await groupDetections(await record(s, [{ rule, ip: IP }]), s.orgId)).muted).toEqual([]);

      const other = await noisy();
      const marked = await other.member('POST', other.url, { organizationId: other.s.orgId });
      expect(marked).toMatchObject({ status: 200, body: { incident: { status: 'false_positive' }, exceptions: [] } });
      expect((await groupDetections(await record(other.s, [{ rule: other.rule, ip: IP }]), other.s.orgId)).muted).toHaveLength(1);
    });
  });

  it('exceptions: members read and estimate, owners change and set an expiry', async () => {
    const s = await setup();
    const { owner, member, stranger, strangerOrg } = await people(s);
    const rule = await s.rule('high', 'Noisy');
    const created = await owner('POST', `/api/v1/sigma/rules/${rule.id}/exceptions`, {
      organizationId: s.orgId, conditions: [{ field: 'entity.user', operator: 'equals', values: ['bob'] }],
    });
    expect(created.status).toBe(201);
    const url = `/api/v1/siem/exceptions/${created.body.exception.id}`;
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    expect((await member('PATCH', url, { organizationId: s.orgId, expiresAt })).status).toBe(403);
    expect((await stranger('PATCH', url, { organizationId: s.orgId, expiresAt })).status).toBe(403);
    expect((await stranger('PATCH', url, { organizationId: strangerOrg.orgId, expiresAt })).status).toBe(404);
    expect((await owner('PATCH', url, { organizationId: s.orgId, conditions: [{ field: 'client_ip', operator: 'cidr', values: ['nope'] }] })).status).toBe(400);
    const changed = await owner('PATCH', url, { organizationId: s.orgId, expiresAt, reason: 'until Friday' });
    expect(changed.body.exception).toMatchObject({ expiresAt, reason: 'until Friday', conditions: [{ field: 'entity.user' }] });
    expect((await owner('PATCH', url, { organizationId: s.orgId, expiresAt: null })).body.exception).toMatchObject({ expiresAt: null, reason: 'until Friday' });

    const list = await member('GET', `/api/v1/siem/exceptions?organizationId=${s.orgId}&state=active`);
    expect(list.body).toMatchObject({ total: 1, exceptions: [{ ruleTitle: 'Noisy', createdByName: s.user.name }] });
    expect((await member('GET', `/api/v1/siem/exceptions?organizationId=${s.orgId}&state=expired`)).body.total).toBe(0);
    expect((await stranger('GET', `/api/v1/siem/exceptions?organizationId=${strangerOrg.orgId}`)).body.total).toBe(0);

    await record(s, [{ rule, metadata: { user: 'bob' } }, { rule, metadata: { user: 'eve' } }]);
    const estimate = await member('POST', '/api/v1/siem/exceptions/estimate', {
      organizationId: s.orgId, ruleId: rule.id, conditions: [{ field: 'entity.user', operator: 'equals', values: ['bob'] }, { field: 'http.path', operator: 'equals', values: ['/x'] }],
    });
    expect(estimate.body).toMatchObject({ scanned: 2, excluded: 0, unknown: 2 });
  });

  it('settings: members read, owners write, wide or broken ranges are refused', async () => {
    const s = await setup();
    const { owner, member, stranger } = await people(s);
    const put = (who: typeof owner, proxyIps: string[]) => who('PUT', '/api/v1/siem/settings', { organizationId: s.orgId, proxyIps });
    expect((await put(member, ['10.0.0.1'])).status).toBe(403);
    expect((await put(stranger, ['10.0.0.1'])).status).toBe(403);
    for (const bad of ['0.0.0.0/0', '::/0', 'proxy.local', '10.0.0.0/99']) expect((await put(owner, [bad])).status).toBe(400);
    expect((await put(owner, ['5.5.5.5', '2001:db8::/32', '5.5.5.5'])).body).toEqual({ proxyIps: ['5.5.5.5', '2001:db8::/32'] });
    expect((await member('GET', `/api/v1/siem/settings?organizationId=${s.orgId}`)).body.proxyIps).toHaveLength(2);
  });

  it('says whom a false positive silences and how many detections it silenced', async () => {
    const s = await setup();
    const { member } = await people(s);
    const rule = await s.rule('critical');
    await group(s, times(6, (i) => ({ rule, ip: `81.2.70.${i}` })));
    const [{ id }] = await incidentsOf(s.orgId);
    const mute = async () => (await member('GET', `/api/v1/incidents/${id}?organizationId=${s.orgId}`)).body.mute;
    expect(await mute()).toEqual({ entities: 6, rules: 1, until: null, silenced: 0 });
    await member('POST', `/api/v1/incidents/${id}/false-positive`, { organizationId: s.orgId });
    await group(s, [...times(4, (i) => ({ rule, ip: `81.2.70.${i}` })), { rule, ip: IP }]);
    expect(await mute()).toEqual({ entities: 6, rules: 1, until: expect.any(String), silenced: 4 });
  });

  it('proposes an address in front of many clients as a proxy, to admins only', async () => {
    const s = await setup();
    const { owner, member, stranger, strangerOrg } = await people(s);
    const rule = await s.rule('low');
    await group(s, [
      ...times(12, (i) => ({ rule, metadata: { remote_addr: '93.184.216.34', x_forwarded_for: `81.2.71.${i}` } })),
      ...times(3, (i) => ({ rule, metadata: { remote_addr: '172.68.10.10', x_forwarded_for: `81.2.72.${i}` } })),
      ...times(5, (i) => ({ rule, metadata: { remote_addr: '93.184.216.35', x_forwarded_for: `81.2.73.${i}` } })),
    ]);
    const settings = (who: typeof owner, org = s.orgId) => who('GET', `/api/v1/siem/settings?organizationId=${org}`);
    const { body } = await settings(owner);
    expect(body.suggestedProxies).toEqual([
      expect.objectContaining({ entry: '93.184.216.34', provider: null, clients: 12, detections: 12 }),
      expect.objectContaining({ entry: '172.64.0.0/13', provider: 'Cloudflare', clients: 3 }),
    ]);
    expect((await settings(member)).body).toEqual({ proxyIps: [] });
    expect((await settings(stranger, strangerOrg.orgId)).body.suggestedProxies).toEqual([]);
    await owner('PUT', '/api/v1/siem/settings', { organizationId: s.orgId, proxyIps: ['93.184.216.34', '172.64.0.0/13'] });
    expect((await settings(owner)).body.suggestedProxies).toEqual([]);
  });

  it('nobody reaches another organization', async () => {
    const s = await setup();
    const { stranger, strangerOrg } = await people(s);
    const rule = await s.rule('critical');
    const ids = await group(s, [{ rule, ip: IP }]);
    const [{ id }] = await incidentsOf(s.orgId);
    const theirs = await group(strangerOrg, [{ rule: await strangerOrg.rule('critical'), ip: IP }]);
    const [mine] = await incidentsOf(strangerOrg.orgId);
    const before = await detectionsOf(s.orgId);
    for (const org of [s.orgId, strangerOrg.orgId]) {
      const expected = org === s.orgId ? 403 : 404;
      const calls = [
        stranger('POST', `/api/v1/incidents/${id}/merge`, { organizationId: org, otherIncidentId: mine.id }),
        stranger('POST', `/api/v1/incidents/${id}/detections`, { organizationId: org, detectionEventIds: theirs, move: true }),
        stranger('POST', '/api/v1/incidents', { organizationId: org, detectionEventIds: ids, move: true }),
        stranger('GET', `/api/v1/incidents/${id}/detections?organizationId=${org}`),
        stranger('GET', `/api/v1/incidents/${id}/false-positive?organizationId=${org}`),
        stranger('POST', `/api/v1/incidents/${id}/false-positive`, { organizationId: org }),
      ];
      expect((await Promise.all(calls)).map((r) => r.status)).toEqual(calls.map(() => expected));
    }
    for (const path of ['detections', 'detections/groups', 'settings', 'exceptions']) {
      expect((await stranger('GET', `/api/v1/siem/${path}?organizationId=${s.orgId}`)).status).toBe(403);
    }
    expect((await stranger('GET', `/api/v1/siem/detections?organizationId=${strangerOrg.orgId}&projectId=${s.projectId}`)).body.total).toBe(0);
    expect(await detectionsOf(s.orgId)).toEqual(before);
    expect(await invariants(strangerOrg.orgId, 1)).toEqual([]);
  });

  it('deleting an incident keeps its detections, which open nothing by themselves', async () => {
    const s = await setup();
    const { member } = await people(s);
    const rule = await s.rule('high');
    await group(s, times(3, () => ({ rule, ip: IP })));
    const [{ id }] = await incidentsOf(s.orgId);
    expect((await member('DELETE', `/api/v1/siem/incidents/${id}?organizationId=${s.orgId}`)).status).toBe(204);
    await group(s, [{ rule, ip: IP }]);
    expect(await incidentsOf(s.orgId)).toEqual([]);
    expect(await invariants(s.orgId, 4)).toEqual([]);
  });
});
