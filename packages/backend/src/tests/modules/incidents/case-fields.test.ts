import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { csvCell } from '../../../modules/incidents/csv.js';
import { createTestContext } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';
import { insertIncident } from './fixtures.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await build();
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

async function setup() {
  const ctx = await createTestContext();
  const session = await createTestSession(ctx.user.id);
  return { ...ctx, orgId: ctx.organization.id, token: session.token };
}

let mine: Awaited<ReturnType<typeof setup>>;
let other: Awaited<ReturnType<typeof setup>>;

beforeEach(async () => {
  mine = await setup();
  other = await setup();
});

const call = (method: 'GET' | 'PATCH' | 'POST', url: string, payload?: object, token = mine.token) =>
  app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });

const list = async (query: string) => {
  const res = await call('GET', `/api/v1/incidents?organizationId=${mine.orgId}${query}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().incidents.map((i: { title: string }) => i.title);
};

const seed = (title: string, extra: Partial<Parameters<typeof insertIncident>[0]> = {}) =>
  insertIncident({ organizationId: mine.orgId, title, ...extra });

const set = (id: string, values: Record<string, unknown>) =>
  db.updateTable('incidents').set(values).where('id', '=', id).execute();

const row = (id: string) => db.selectFrom('incidents').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

describe('case fields', () => {
  it('saves priority, label and reference, each in the history and the audit log', async () => {
    const incident = await seed('one', { severity: 'high' });
    const res = await call('PATCH', `/api/v1/incidents/${incident.id}`, {
      organizationId: mine.orgId,
      priority: 'P1',
      tlp: 'AMBER+STRICT',
      caseReference: '  OPS-12  ',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ priority: 'P1', tlp: 'AMBER+STRICT', caseReference: 'OPS-12' });

    const actions = await db
      .selectFrom('incident_history')
      .select('action')
      .where('incident_id', '=', incident.id)
      .execute();
    expect(actions.map((a) => a.action).sort()).toEqual(['priority_change', 'reference_change', 'tlp_change']);

    const cleared = await call('PATCH', `/api/v1/incidents/${incident.id}`, {
      organizationId: mine.orgId,
      priority: null,
      tlp: null,
      caseReference: '',
    });
    expect(cleared.json()).toMatchObject({ priority: null, tlp: null, caseReference: null });
  });

  it('refuses unknown values and incidents of another organization', async () => {
    const incident = await seed('one');
    const bad = await call('PATCH', `/api/v1/incidents/${incident.id}`, { organizationId: mine.orgId, tlp: 'PINK' });
    expect(bad.statusCode).toBe(400);
    const foreign = await call(
      'PATCH',
      `/api/v1/incidents/${incident.id}`,
      { organizationId: other.orgId, tlp: 'RED' },
      other.token
    );
    expect(foreign.statusCode).toBe(404);
    expect((await row(incident.id)).tlp).toBeNull();
  });
});

describe('list filters and sorting', () => {
  it('filters by effective priority, label, title and creation date', async () => {
    const a = await seed('Disk 100% full', { severity: 'critical', createdAt: new Date('2026-03-01T10:00:00Z') });
    const b = await seed('disk_1 slow', { severity: 'low', createdAt: new Date('2026-03-05T10:00:00Z') });
    await seed('login storm', { severity: 'low', createdAt: new Date('2026-04-01T10:00:00Z') });
    await set(b.id, { priority: 'P1', tlp: 'RED' });

    expect((await list('&priority=P1')).sort()).toEqual([a.title, b.title].sort());
    expect(await list('&tlp=RED')).toEqual([b.title]);
    expect((await list('&tlp=none')).sort()).toEqual(['Disk 100% full', 'login storm']);
    // Wildcards are taken literally.
    expect(await list(`&q=${encodeURIComponent('100%')}`)).toEqual([a.title]);
    expect(await list('&q=disk_')).toEqual([b.title]);
    expect(
      (await list('&from=2026-03-01T00:00:00.000Z&to=2026-03-31T23:59:59.999Z')).sort()
    ).toEqual([a.title, b.title].sort());
  });

  it('sorts by priority, label and title', async () => {
    const low = await seed('b low', { severity: 'low' });
    const critical = await seed('c critical', { severity: 'critical' });
    await seed('a medium', { severity: 'medium' });
    await set(low.id, { tlp: 'RED' });
    await set(critical.id, { tlp: 'GREEN' });

    expect(await list('&sort=priority&order=desc')).toEqual(['c critical', 'a medium', 'b low']);
    expect(await list('&sort=tlp&order=desc')).toEqual(['b low', 'c critical', 'a medium']);
    expect(await list('&sort=title&order=asc')).toEqual(['a medium', 'b low', 'c critical']);
  });
});

describe('bulk actions', () => {
  const bulk = (ids: string[], action: string, extra: object = {}) =>
    call('POST', '/api/v1/incidents/bulk', { organizationId: mine.orgId, ids, action, ...extra });

  it('reopens, marks false positive and changes severity, only in the organization', async () => {
    const security = await seed('security', { status: 'resolved', severity: 'low' });
    const uptime = await seed('uptime', { source: 'manual', severity: 'low' });
    const foreign = await insertIncident({ organizationId: other.orgId, status: 'resolved', severity: 'low' });

    const reopened = (await bulk([security.id, foreign.id], 'reopen')).json();
    expect(reopened.updated.map((i: { id: string }) => i.id)).toEqual([security.id]);
    expect(reopened.skipped).toEqual([{ id: foreign.id, reason: 'not_found' }]);
    expect((await row(security.id)).status).toBe('open');
    expect((await row(foreign.id)).status).toBe('resolved');

    const marked = (await bulk([security.id, uptime.id, foreign.id], 'false_positive')).json();
    expect(marked.updated.map((i: { id: string }) => i.id)).toEqual([security.id]);
    expect(marked.skipped).toContainEqual({ id: uptime.id, reason: 'invalid_transition' });
    expect(marked.skipped).toContainEqual({ id: foreign.id, reason: 'not_found' });

    const raised = await bulk([security.id, uptime.id, foreign.id], 'severity', { severity: 'critical' });
    expect(raised.statusCode, raised.body).toBe(200);
    expect((await row(uptime.id)).severity).toBe('critical');
    expect((await row(uptime.id)).manual_severity).toBe('critical');
    expect((await row(foreign.id)).severity).toBe('low');

    const audit = await db
      .selectFrom('audit_log')
      .select(['resource_id', 'action'])
      .where('organization_id', '=', mine.orgId)
      .execute();
    // One entry per changed incident: reopen, false positive, two severities.
    expect(audit.map((a) => a.resource_id).sort()).toEqual([security.id, security.id, security.id, uptime.id].sort());
  });

  it('needs a severity, and membership of the organization', async () => {
    const incident = await seed('one');
    expect((await bulk([incident.id], 'severity')).statusCode).toBe(400);
    const outsider = await call(
      'POST',
      '/api/v1/incidents/bulk',
      { organizationId: mine.orgId, ids: [incident.id], action: 'reopen' },
      other.token
    );
    expect(outsider.statusCode).toBe(403);
  });
});

describe('CSV export', () => {
  it('neutralises formulas', () => {
    for (const text of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', ' =1', '\r=1', '＝1']) {
      expect(csvCell(text).replace(/^"/, ''), JSON.stringify(text)).toMatch(/^'/);
    }
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe('"\'=HYPERLINK(""http://x"",""y"")"');
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell(-1)).toBe('-1');
  });

  it('keeps the names of a RED incident, and of a risk score, out of the titles', async () => {
    const red = await seed('restricted one');
    await set(red.id, { tlp: 'RED' });
    await db
      .insertInto('incident_grouping_keys')
      .values({ organization_id: mine.orgId, project_id: mine.project.id, grouping_key: 'host:payroll-db', incident_id: red.id })
      .execute();
    await seed('Disk full on payroll-db');
    const scored = await seed('High risk user: maria.rossi');
    await db
      .insertInto('incident_history')
      .values({ incident_id: scored.id, action: 'created', metadata: { reason: 'risk_score', entityType: 'user' } })
      .execute();
    await seed('Disk full on web-01');

    const res = await call('GET', `/api/v1/incidents/export?organizationId=${mine.orgId}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain('payroll-db');
    expect(res.body).not.toContain('maria.rossi');
    expect(res.body).toContain('Disk full on [name withheld]');
    expect(res.body).toContain('A user account reached the risk threshold,');
    expect(res.body).toContain('Disk full on web-01');
  });

  it('exports the filtered list of the organization', async () => {
    const incident = await seed('=cmd|calc', { severity: 'high' });
    await insertIncident({ organizationId: other.orgId, title: 'of somebody else' });
    const res = await call('GET', `/api/v1/incidents/export?organizationId=${mine.orgId}&limit=1`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.body).toContain(incident.id);
    expect(res.body).toContain(",'=cmd|calc,");
    expect(res.body).not.toContain('somebody else');

    const outsider = await call('GET', `/api/v1/incidents/export?organizationId=${mine.orgId}`, undefined, other.token);
    expect(outsider.statusCode).toBe(403);
  });
});
