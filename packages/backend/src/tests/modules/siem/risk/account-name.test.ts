/** Who an incident of the score of a user is about: told to owners and admins, and nowhere else. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../../server.js';
import { db } from '../../../../database/index.js';
import { accessTokensService } from '../../../../modules/access-tokens/service.js';
import { incidentsService } from '../../../../modules/incidents/service.js';
import { notificationChannelsService } from '../../../../modules/notification-channels/service.js';
import { flushNotices } from '../../../../modules/siem/grouping/notify.js';
import { mergeIncidents } from '../../../../modules/siem/incident-actions.js';
import { saveRiskSettings } from '../../../../modules/siem/risk/settings.js';
import { IncidentChangeFeed } from '../../../../modules/siem/sse-events.js';
import { webhookDispatcher } from '../../../../modules/webhooks/index.js';
import { incidentNotificationQueue, processIncidentNotification } from '../../../../queue/jobs/incident-notification.js';
import { createTestSession } from '../../../helpers/auth.js';
import { createTestUser } from '../../../helpers/factories.js';
import { addOrgMember } from '../../incidents/fixtures.js';
import { quietConsole, setup, times, type Setup } from '../grouping/helpers.js';
import { batch, enable, riskIncidents, riskKeys } from './helpers.js';

const NAME = 'marker.rossi';
const OTHER = 'marker.bianchi';
const MARKER = /marker/i;
const TITLE = 'A user account reached the risk threshold';

describe('the account of a risk incident', () => {
  let app: FastifyInstance;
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

  let net = 0;
  /** Twenty addresses try one account: the detections are mainly about the addresses, so none joins its incident. */
  async function attack(s: Setup, user: string) {
    net++;
    const hits = [];
    for (let i = 1; i <= 20; i++) {
      const rule = await s.rule('low', i === 1 ? `Login of ${user} refused` : undefined);
      hits.push({ rule, ip: `198.51.100.${i + 20 * (net % 10)}`, metadata: { user } });
    }
    await batch(s, hits);
  }

  async function people(s: Setup) {
    const [member, admin] = [await createTestUser(), await createTestUser()];
    await addOrgMember(s.orgId, member.id, 'member');
    await addOrgMember(s.orgId, admin.id, 'admin');
    const client = async (userId: string) => {
      const { token } = await createTestSession(userId);
      return async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
        const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
        expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(200);
        return res.body;
      };
    };
    return { adminId: admin.id, owner: await client(s.user.id), admin: await client(admin.id), member: await client(member.id) };
  }

  const scored = async () => {
    const s = await setup();
    await enable(s, { entities: false, users: true });
    await attack(s, NAME);
    return s;
  };

  it('two accounts have an incident each, and owners and admins tell them apart', async () => {
    const s = await scored();
    await attack(s, OTHER);
    // More about the first joins its own.
    await attack(s, NAME);
    const incidents = await riskIncidents(s.orgId);
    expect(incidents.map((i) => i.title)).toEqual([TITLE, TITLE]);
    expect((await riskKeys(s.orgId)).map((k) => [k.grouping_key, k.incident_id])).toEqual([
      [`risk:user:${OTHER}`, incidents[1].id],
      [`risk:user:${NAME}`, incidents[0].id],
    ]);

    const { owner, admin } = await people(s);
    for (const call of [owner, admin]) {
      for (const base of ['/api/v1/incidents', '/api/v1/siem/incidents']) {
        const { incidents: listed } = JSON.parse(await call('GET', `${base}?organizationId=${s.orgId}`));
        const names = new Map(listed.map((i: any) => [i.id, i.riskAccount?.name]));
        expect([names.get(incidents[0].id), names.get(incidents[1].id)]).toEqual([NAME, OTHER]);
      }
      const { incident } = JSON.parse(await call('GET', `/api/v1/incidents/${incidents[0].id}?organizationId=${s.orgId}`));
      expect(incident.riskAccount).toEqual({
        name: NAME,
        path: `/dashboard/security/entities/detail?type=user&value=${NAME}&projectId=${s.projectId}`,
      });
    }
  });

  it('is in no answer to a member, and a former admin is one at once', async () => {
    const s = await scored();
    const [{ id }] = await riskIncidents(s.orgId);
    const { admin, adminId, member } = await people(s);
    const q = `organizationId=${s.orgId}`;
    const answers = async (call: typeof member) => [
      await call('GET', `/api/v1/incidents?${q}`),
      await call('GET', `/api/v1/siem/incidents?${q}`),
      await call('GET', `/api/v1/incidents/${id}?${q}`),
      await call('GET', `/api/v1/incidents/${id}/history?${q}`),
      await call('GET', `/api/v1/incidents/${id}/detections?${q}`),
      await call('GET', `/api/v1/incidents/export?${q}`),
      await call('PATCH', `/api/v1/incidents/${id}`, { organizationId: s.orgId, priority: 'P1' }),
      await call('POST', '/api/v1/incidents/bulk', { organizationId: s.orgId, ids: [id], action: 'acknowledge' }),
    ];
    const seen = await answers(member);
    expect(seen.join('\n')).not.toMatch(MARKER);
    expect(seen.join('\n')).not.toContain('riskAccount');
    // Nor a hash to check a guess against.
    expect(seen.join('\n')).not.toMatch(/[0-9a-f]{64}/);
    // They read that it is about an account.
    const detail = JSON.parse(seen[2]);
    expect(detail.incident.title).toBe(TITLE);
    expect(detail.incident.description).toContain('Owners and admins can see which account.');
    expect(detail.history.find((h: any) => h.action === 'created').metadata).toMatchObject({ entityType: 'user', riskCrossed: true });

    expect(await admin('GET', `/api/v1/incidents/${id}?${q}`)).toMatch(MARKER);
    await db.updateTable('organization_members').set({ role: 'member' }).where('organization_id', '=', s.orgId).where('user_id', '=', adminId).execute();
    expect((await answers(admin)).join('\n')).not.toMatch(MARKER);
  });

  it('leaves by no way out', async () => {
    const s = await scored();
    const [incident] = await riskIncidents(s.orgId);
    const { owner } = await people(s);
    const out: Record<string, unknown> = {};

    const channel = await notificationChannelsService.createChannel(s.orgId, {
      name: 'ops',
      type: 'webhook',
      config: { url: 'https://example.com/hook' },
    });
    await db.insertInto('incident_channels').values({ incident_id: incident.id, channel_id: channel.id }).execute();
    const sent = vi.spyOn(webhookDispatcher, 'enqueue').mockResolvedValue(undefined as never);
    await flushNotices(s.orgId);
    const opened = vi.mocked(incidentNotificationQueue.add).mock.calls.map((c) => c[1] as any).find((j) => j.incidentId === incident.id);
    const update = { ...opened, kind: 'updated', noticeId: 'n1', description: `New in this incident: Login of ${NAME} refused.` };
    const summary = { ...opened, kind: 'summary', noticeId: 'n2', incidentId: null, title: '1 more', incidents: [{ id: incident.id, title: `High risk user: ${NAME}` }] };
    for (const data of [opened, update, summary]) await processIncidentNotification({ id: 'j', name: 'x', data } as never);
    out.queued = opened;
    out.webhooks = sent.mock.calls;
    expect(sent.mock.calls.length).toBeGreaterThanOrEqual(2);
    out.inApp = await db.selectFrom('notifications').selectAll().where('organization_id', '=', s.orgId).execute();
    expect(out.inApp).not.toEqual([]);

    // Even asked for by an owner.
    out.export = await owner('GET', `/api/v1/incidents/export?organizationId=${s.orgId}`);
    out.live = new IncidentChangeFeed(Date.now() - 60_000).consume(
      await incidentsService.listUpdatedSince({ organizationId: s.orgId, since: new Date(Date.now() - 60_000) }),
      100
    );
    expect(out.live).not.toEqual([]);
    out.liveOne = await incidentsService.getItem(incident.id, s.orgId);

    // An owner is told the account there too (see mcp/tools-security.test.ts): a member is not.
    const reader = await createTestUser();
    await addOrgMember(s.orgId, reader.id, 'member');
    const { token } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId: reader.id,
      createdBy: reader.id,
      name: 't',
      scopes: ['security'] as never,
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });
    for (const [name, args] of [
      ['list_incidents', { organizationId: s.orgId }],
      ['get_incident', { organizationId: s.orgId, incidentId: incident.id }],
    ] as const) {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      });
      expect(res.body).toContain(TITLE);
      out[name] = res.body;
    }

    await owner('PATCH', `/api/v1/incidents/${incident.id}`, { organizationId: s.orgId, status: 'resolved' });
    out.audit = await db.selectFrom('audit_log').selectAll().where('organization_id', '=', s.orgId).execute();
    // What anything written later would read.
    out.stored = await db.selectFrom('incidents').selectAll().where('organization_id', '=', s.orgId).execute();
    out.history = await db.selectFrom('incident_history').selectAll().where('incident_id', '=', incident.id).execute();
    for (const [way, said] of Object.entries(out)) expect(JSON.stringify(said), way).not.toMatch(MARKER);
  });

  it('is still known after a merge, and gone once users are no longer scored', async () => {
    const s = await scored();
    await attack(s, OTHER);
    const [first, second] = await riskIncidents(s.orgId);
    await mergeIncidents(s.orgId, [first.id, second.id], { userId: s.user.id });
    const { owner } = await people(s);
    const nameIn = async (id: string) =>
      JSON.parse(await owner('GET', `/api/v1/incidents/${id}?organizationId=${s.orgId}`)).incident.riskAccount?.name;
    expect(await nameIn(first.id)).toBe(NAME);
    expect(await nameIn(second.id)).toBe(OTHER);
    await saveRiskSettings(s.orgId, { users: false }, s.user.id);
    expect(await nameIn(first.id)).toBeUndefined();
  });
});
