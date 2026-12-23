/** What a member can tell of an incident the score of a person opened: that it is there and how many detections it has. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../../server.js';
import { db } from '../../../../database/index.js';
import { spellingsOf } from '../../../../modules/siem/risk/outgoing.js';
import { incidentNotificationQueue } from '../../../../queue/jobs/incident-notification.js';
import { createTestSession } from '../../../helpers/auth.js';
import { mcpClient, personIn, userToken } from '../../mcp/security-helpers.js';
import { detectionsOf, incidentsOf, quietConsole, setup, times, type Setup } from '../grouping/helpers.js';
import { batch, enable, riskIncidents } from './helpers.js';

const NAME = 'marker.rossi';
const NOTE = 'Its detections name a person. Owners and admins can see them.';

describe('incidents about a person, for members', () => {
  let app: FastifyInstance;
  const { call } = mcpClient(() => app);
  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    quietConsole();
    vi.spyOn(incidentNotificationQueue, 'add').mockResolvedValue({} as never);
  });
  afterEach(() => vi.restoreAllMocks());

  async function reader(s: Setup, role: 'member' | 'admin') {
    const { id } = await personIn(s.orgId, role);
    const { token } = await createTestSession(id);
    const send = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: Record<string, unknown>) => {
      const url = method === 'GET' ? `/api/v1${path}${path.includes('?') ? '&' : '?'}organizationId=${s.orgId}` : `/api/v1${path}`;
      const res = await app.inject({
        method, url, headers: { authorization: `Bearer ${token}` }, ...(payload && { payload: { organizationId: s.orgId, ...payload } }),
      });
      return { status: res.statusCode, text: res.body, data: res.json() };
    };
    return { get: (path: string) => send('GET', path), send, mcp: await userToken(id) };
  }

  /** Twenty small detections mainly about one account. */
  async function scored(user = NAME, title?: string) {
    const s = await setup();
    await enable(s, { users: true });
    const rules = await Promise.all(times(20, (i) => s.rule('low', i === 0 ? title : undefined)));
    await batch(s, rules.map((rule) => ({ rule, metadata: { user } })));
    const [incident] = await riskIncidents(s.orgId);
    expect(incident.detection_count).toBe(20);
    return { s, incident, rules };
  }

  it('gives no detection, summary or proposal, and says why and how many', async () => {
    const { s, incident, rules } = await scored();
    await db
      .updateTable('incidents')
      .set({ ip_reputation: JSON.stringify({ '203.0.113.9': {} }) as never, geo_data: JSON.stringify({ '203.0.113.9': {} }) as never })
      .where('id', '=', incident.id)
      .execute();
    const member = await reader(s, 'member');
    const at = `/incidents/${incident.id}`;

    const detail = await member.get(at);
    expect(detail.data).toMatchObject({ detections: [], detectionsWithheld: { reason: NOTE, count: 20 }, incident: { detectionCount: 20 } });
    expect(detail.data).not.toHaveProperty('detectionSummary');
    expect(detail.data).not.toHaveProperty('mute');
    expect(detail.data.incident).toMatchObject({ ipReputation: null, geoData: null, timeWindowStart: null, timeWindowEnd: null });
    const list = { detections: [], total: 20, withheld: NOTE };
    expect((await member.get(`${at}/detections`)).data).toEqual(list);
    // Not a way to ask what is in it.
    expect((await member.get(`${at}/detections?ruleId=${crypto.randomUUID()}`)).data).toEqual(list);
    expect((await member.get(`/incidents?ruleId=${rules[0].id}`)).data.total).toBe(0);
    expect((await member.get(`${at}/false-positive`)).data).toEqual({ proposals: [], withheld: NOTE });
    const got = await call(member.mcp, 'get_incident', { incidentId: incident.id });
    expect(got.data).toMatchObject({ detections: [], detectionsTotal: 20, detectionsWithheld: NOTE });
    for (const { text } of [detail, got, await member.get('/incidents'), await call(member.mcp, 'list_incidents')]) expect(text).not.toContain(NAME);
    expect(incident.description).toMatch(/threshold\. 20 detections\. Owners/);

    const admin = await reader(s, 'admin');
    const full = (await admin.get(at)).data;
    expect(full.detections).toHaveLength(20);
    expect(full.detectionSummary.entities).toEqual([{ type: 'user', value: NAME, count: 20 }]);
    expect(full).not.toHaveProperty('detectionsWithheld');
    expect((await admin.get(`/incidents?ruleId=${rules[0].id}`)).data.total).toBe(1);
    expect((await call(admin.mcp, 'get_incident', { incidentId: incident.id })).data.detections).toHaveLength(20);
  });

  it('the detections stay in every list, as if in no incident', async () => {
    const { s, incident, rules } = await scored();
    const [first] = await detectionsOf(s.orgId);
    const paths = [
      '/siem/detections?limit=50',
      '/siem/detections?limit=50&withoutIncident=true',
      '/siem/detections/groups?limit=50',
      '/siem/detections/groups?limit=50&withoutIncident=true',
      `/siem/detections?like=${first.id}`,
      `/sigma/rules/${rules[0].id}/matches`,
    ];
    const member = await reader(s, 'member');
    for (const path of paths) {
      const { data, text } = await member.get(path);
      expect(data.total, path).toBe(/like|matches/.test(path) ? 1 : 20);
      expect(text, path).not.toContain(incident.id);
    }
    for (const [tool, args] of [['list_detections', { limit: 50 }], ['get_sigma_rule', { ruleId: rules[0].id }]] as const) {
      const res = await call(member.mcp, tool, args);
      expect(res.isError, res.text).toBe(false);
      expect(res.text).toContain(NAME);
      expect(res.text).not.toContain(incident.id);
    }
    const admin = await reader(s, 'admin');
    expect((await admin.get(paths[2])).text).toContain(incident.id);
    expect((await admin.get(paths[1])).data.total).toBe(0);
  });

  it('a member cannot find out by moving, adding or merging', async () => {
    const { s, incident } = await scored();
    const other = await s.rule('critical', 'Odd login');
    await batch(s, [{ rule: other, ip: '203.0.113.9' }]);
    const ordinary = (await incidentsOf(s.orgId)).find((i) => i.id !== incident.id)!;
    const held = (await detectionsOf(s.orgId)).filter((d) => d.incident_id === incident.id).map((d) => d.id);
    const member = await reader(s, 'member');
    const tries = [
      ['/incidents', { detectionEventIds: [held[0]] }],
      ['/incidents', { detectionEventIds: [held[0]], move: true }],
      [`/incidents/${ordinary.id}/detections`, { detectionEventIds: [held[0]], move: true }],
      [`/incidents/${incident.id}/detections`, { detectionEventIds: [held[0]] }],
      [`/incidents/${ordinary.id}/merge`, { otherIncidentId: incident.id }],
    ] as const;
    for (const [path, body] of tries) {
      const res = await member.send('POST', path, body);
      expect(res, path).toMatchObject({ status: 403, data: { code: 'admins_only' } });
      expect(res.text).not.toContain(incident.id);
    }
    const { groups } = (await member.get('/siem/detections/groups?limit=50')).data;
    const row = groups.find((g: any) => g.entity.value === NAME);
    const { ruleId, projectId, service, severity, entity, from, to } = row;
    const ref = { ruleId, projectId, service, severity, entity, from, to };
    expect((await member.send('POST', '/incidents', { detectionGroups: [{ ...ref, incidentId: null }] })).status).toBe(403);
    expect((await member.send('POST', '/incidents', { detectionGroups: [{ ...ref, incidentId: incident.id }] })).status).toBe(404);
    expect((await detectionsOf(s.orgId)).filter((d) => d.incident_id === incident.id)).toHaveLength(20);

    // An admin does, and members read no trace of the two being one.
    const admin = await reader(s, 'admin');
    const merged = await admin.send('POST', `/incidents/${ordinary.id}/merge`, { otherIncidentId: incident.id });
    expect(merged.status, merged.text).toBe(200);
    for (const [id, joined] of [[ordinary.id, incident.id], [incident.id, ordinary.id]]) {
      const seen = await member.get(`/incidents/${id}`);
      expect(seen.text).not.toContain(joined);
      expect(seen.data.history.filter((h: any) => h.action.startsWith('merged'))).toEqual([]);
    }
  });

  it('hides the links between it and an incident whose title can name the person', async () => {
    const { s, incident } = await scored();
    await batch(s, [{ rule: await s.rule('critical', 'Odd login'), ip: '203.0.113.9' }]);
    const ordinary = (await incidentsOf(s.orgId)).find((i) => i.id !== incident.id)!;
    const link = (id: string, to: string) => db.updateTable('incidents').set({ previous_incident_id: to }).where('id', '=', id).execute();
    await link(incident.id, ordinary.id);
    await link(ordinary.id, incident.id);
    await db
      .insertInto('incident_history')
      .values({
        incident_id: incident.id, user_id: null, action: 'tlp_change', field_name: 'tlp', old_value: null, new_value: 'AMBER',
        metadata: { reason: 'inherited', from: 'linked', fromIncidentId: ordinary.id },
      })
      .execute();
    const member = await reader(s, 'member');
    for (const [id, other] of [[incident.id, ordinary.id], [ordinary.id, incident.id]]) {
      const changed = await member.send('PATCH', `/incidents/${id}`, { priority: 'P1' });
      expect(changed.status).toBe(200);
      const got = await call(member.mcp, 'get_incident', { incidentId: id });
      for (const { text } of [changed, await member.get(`/incidents/${id}`), await member.get(`/incidents/${id}/history`), got]) {
        expect(text).not.toContain(other);
      }
    }
    expect((await member.get(`/incidents/${incident.id}/history`)).text).toContain('AMBER');
    const admin = await reader(s, 'admin');
    expect((await admin.get(`/incidents/${ordinary.id}`)).data.incident.previousIncidentId).toBe(incident.id);
  });

  it('only owners and admins read that a person crossed the threshold in an ordinary incident', async () => {
    const s = await setup();
    await enable(s, { users: true });
    await batch(s, [{ rule: await s.rule('critical', 'Odd login'), metadata: { user: NAME } }]);
    await batch(s, await Promise.all(times(20, async () => ({ rule: await s.rule('low'), metadata: { user: NAME } }))));
    const [incident] = await incidentsOf(s.orgId);
    const rows = await db.selectFrom('incident_history').selectAll().where('incident_id', '=', incident.id).execute();
    const own = rows.filter((r) => r.metadata?.reason === 'risk_score');
    expect(own.length).toBeGreaterThan(0);
    for (const r of own) expect(r.metadata).toMatchObject({ entityType: 'user' });
    expect(JSON.stringify(own)).not.toContain(NAME);

    const [member, admin] = [await reader(s, 'member'), await reader(s, 'admin')];
    const at = `/incidents/${incident.id}`;
    for (const answer of [await member.get(at), await member.get(`${at}/history`), await call(member.mcp, 'get_incident', { incidentId: incident.id })]) {
      expect(answer.text).not.toMatch(/risk_score|riskCrossed/);
    }
    for (const answer of [await admin.get(at), await call(admin.mcp, 'get_incident', { incidentId: incident.id })]) {
      expect(answer.text).toContain('risk_score');
    }
    expect((await member.get(at)).data.detections.length).toBeGreaterThan(0);
  });

  it('members still read it of an address', async () => {
    const s = await setup();
    await enable(s);
    const ip = '81.2.69.160';
    await batch(s, [{ rule: await s.rule('critical', 'Odd login'), ip }]);
    await batch(s, await Promise.all(times(20, async () => ({ rule: await s.rule('low'), ip }))));
    const [incident] = await incidentsOf(s.orgId);
    expect((await (await reader(s, 'member')).get(`/incidents/${incident.id}/history`)).text).toContain('risk_score');
  });

  it('the page of a host does not say which of its detections are in it', async () => {
    const s = await setup();
    await enable(s, { users: true });
    const rules = await Promise.all(times(20, () => s.rule('low')));
    await batch(s, rules.map((rule) => ({ rule, metadata: { user: NAME, hostname: 'web-1' } })));
    const ids = (await riskIncidents(s.orgId)).filter((i) => i.title.startsWith('A user')).map((i) => i.id);
    expect(ids).toHaveLength(1);
    const member = await reader(s, 'member');
    const page = await member.get(`/siem/risk/entity?type=host&value=web-1&projectId=${s.projectId}`);
    const answers = [
      page,
      await member.get('/siem/risk/entities'),
      await call(member.mcp, 'get_entity', { type: 'host', value: 'web-1' }),
      await call(member.mcp, 'list_entities', {}),
    ];
    for (const { text } of answers) expect(text).not.toContain(ids[0]);
    expect(page.data.entity.contributions.length).toBeGreaterThan(0);
  });

  it('cuts the name from rule titles with and without its domain', async () => {
    expect(spellingsOf('CORP\\mario')).toEqual(['CORP\\mario', 'mario']);
    expect(spellingsOf('mario@corp.example')).toEqual(['mario@corp.example', 'mario']);
    expect(spellingsOf('mario')).toEqual(['mario']);
    for (const user of ['CORP\\marker', 'marker@corp.example']) {
      const { incident } = await scored(user, 'Login of marker refused');
      expect(incident.description).toContain('Login of [name withheld] refused');
      expect(incident.description).not.toMatch(/marker/i);
    }
  });
});
