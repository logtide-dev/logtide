import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

const queueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));

vi.mock('../../../queue/connection.js', async (orig) => ({
  ...((await orig()) as object),
  createQueue: vi.fn(() => ({ add: queueAdd })),
}));

import { sql } from 'kysely';
import { SIGMA_READINESS_STATES } from '@logtide/shared';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import { computeProjectReadiness, readinessForProject, runDueReadiness } from '../../../modules/sigma/logsource/readiness.js';
import { rulesCsv } from '../../../modules/sigma/rule-export.js';
import { createTestContext, createTestLog, createTestProject, createTestSigmaRule } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';
import { createOrgMemberWithSession } from '../../helpers/roles.js';

const auth = (token: string) => ({ authorization: `Bearer ${token}` });
const BASE = '/api/v1/sigma/logsource';
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

const UA_RULE = {
  title: 'Scanner user agent',
  level: 'high',
  logsource: { category: 'webserver' },
  detection: { selection: { 'cs-user-agent|contains': 'sqlmap/' }, condition: 'selection' },
};
const WEB_TARGETS = [{ category: 'webserver' }, { service: 'nginx' }];
const nginxLog = () => ({
  id: crypto.randomUUID(), service: 'nginx', level: 'info', message: 'GET / 200',
  metadata: { user_agent: 'sqlmap/1.7', http_method: 'GET' }, time: new Date(),
});

describe('logsource mappings', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => queueAdd.mockClear());

  async function setup() {
    const ctx = await createTestContext();
    const session = await createTestSession(ctx.user.id);
    const orgId = ctx.organization.id;
    const rule = await createTestSigmaRule({ organizationId: orgId, emailRecipients: ['ops@example.com'], ...UA_RULE });
    return { ...ctx, orgId, projectId: ctx.project.id, rule, headers: auth(session.token) };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  const createMapping = (s: Setup, extra: object = {}) =>
    app.inject({
      method: 'POST', url: `${BASE}/mappings`, headers: s.headers,
      payload: { organizationId: s.orgId, servicePattern: 'nginx*', targets: WEB_TARGETS, ...extra },
    });

  const runJob = (s: Setup) =>
    processSigmaDetection({ data: { logs: [nginxLog()], organizationId: s.orgId, projectId: s.projectId } });

  const events = (s: Setup) =>
    db.selectFrom('detection_events').selectAll().where('organization_id', '=', s.orgId).orderBy('time').execute();

  it('records quietly what a new mapping finds, and normally once the quiet period ends', async () => {
    const s = await setup();
    await runJob(s);
    expect(await events(s)).toHaveLength(0);

    const created = await createMapping(s);
    expect(created.statusCode).toBe(201);
    expect(created.json().mappings).toHaveLength(2);
    const hours = (Date.parse(created.json().mappings[0].quietUntil) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);

    await runJob(s);
    const quiet = await events(s);
    expect(quiet).toHaveLength(1);
    expect(quiet[0]).toMatchObject({ grouping_state: 'apart', grouping_key: null });
    expect(quiet[0].matched_fields).toEqual({ 'cs-user-agent': 'sqlmap/1.7' });
    expect(queueAdd).not.toHaveBeenCalled();

    for (const mapping of created.json().mappings) {
      const patched = await app.inject({
        method: 'PATCH', url: `${BASE}/mappings/${mapping.id}`, headers: s.headers,
        payload: { organizationId: s.orgId, quietHours: 0 },
      });
      expect(patched.json().mapping.quietUntil).toBeNull();
    }
    await runJob(s);
    const after = await events(s);
    expect(after).toHaveLength(2);
    // Alone it opens nothing, but it counts towards an incident.
    expect(after[1].grouping_key).not.toBeNull();
    expect(queueAdd).toHaveBeenCalledTimes(1);

    const audit = await db.selectFrom('audit_log').select('action').where('organization_id', '=', s.orgId).execute();
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['mapping.created', 'mapping.updated']));
  });

  it('applies exceptions written with the rule field names to aliased logs', async () => {
    const s = await setup();
    await createMapping(s, { quietHours: 0 });
    await db.insertInto('sigma_rule_exceptions').values({
      organization_id: s.orgId, sigma_rule_id: s.rule.id,
      conditions: JSON.stringify([{ field: 'cs-user-agent', operator: 'contains', values: ['sqlmap'] }]),
    }).execute();
    await runJob(s);
    expect(await events(s)).toHaveLength(0);
  });

  it('shows what confirming would do without storing or telling anything', async () => {
    const s = await setup();
    for (let i = 1; i <= 2; i++) {
      await createTestLog({ projectId: s.projectId, service: 'nginx', metadata: { user_agent: 'sqlmap/1.7' }, time: minutesAgo(i) });
    }
    await createTestLog({ projectId: s.projectId, service: 'api', metadata: { user_agent: 'sqlmap/1.7' } });

    const preview = () => app.inject({
      method: 'POST', url: `${BASE}/preview`, headers: s.headers,
      payload: { organizationId: s.orgId, servicePattern: 'nginx*', targets: WEB_TARGETS },
    });
    const response = await preview();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      rulesWoken: 1, sampleLogs: 2, detections: 2, services: ['nginx'], truncated: false,
      byRule: [{ ruleId: s.rule.id, title: UA_RULE.title, level: 'high', count: 2 }],
    });
    expect(await events(s)).toHaveLength(0);
    expect(queueAdd).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'GET', url: `${BASE}/mappings?organizationId=${s.orgId}`, headers: s.headers })).json()).toEqual({ mappings: [] });

    // Once confirmed there is nothing left to wake.
    await createMapping(s);
    expect((await preview()).json()).toMatchObject({ rulesWoken: 0, detections: 0 });
  });

  it('suggests mappings for the services it knows, until they are confirmed', async () => {
    const s = await setup();
    await createTestLog({ projectId: s.projectId, service: 'nginx-edge' });
    await createTestLog({ projectId: s.projectId, service: 'billing' });
    const get = () => app.inject({ method: 'GET', url: `${BASE}/suggestions?organizationId=${s.orgId}`, headers: s.headers });
    expect((await get()).json().suggestions).toEqual([
      { service: 'nginx-edge', kind: 'nginx', reason: 'service_name', targets: WEB_TARGETS },
    ]);
    await createMapping(s);
    expect((await get()).json().suggestions).toEqual([]);
  });

  it('keeps field aliases, quiet only for the names that are new', async () => {
    const s = await setup();
    const put = (aliases: string[]) => app.inject({
      method: 'PUT', url: `${BASE}/aliases`, headers: s.headers,
      payload: { organizationId: s.orgId, field: 'cs-user-agent', aliases },
    });
    expect((await put(['user_agent'])).json().alias.quietUntil).toBeNull();
    expect((await put(['user_agent', 'ua'])).json().alias.quietUntil).not.toBeNull();
    const listed = (await app.inject({ method: 'GET', url: `${BASE}/aliases?organizationId=${s.orgId}`, headers: s.headers })).json();
    expect(listed.aliases).toHaveLength(1);
    expect(listed.builtIn.length).toBeGreaterThan(10);
    const removed = await app.inject({
      method: 'DELETE', url: `${BASE}/aliases/${listed.aliases[0].id}?organizationId=${s.orgId}`, headers: s.headers,
    });
    expect(removed.statusCode).toBe(204);
  });

  it('deleting an alias row brings the built-in names back quietly', async () => {
    const s = await setup();
    await createMapping(s, { quietHours: 0 });
    const url = (id: string, extra = '') => `${BASE}/aliases/${id}?organizationId=${s.orgId}${extra}`;
    const put = async (aliases: string[], quietHours = 0) =>
      (await app.inject({
        method: 'PUT', url: `${BASE}/aliases`, headers: s.headers,
        payload: { organizationId: s.orgId, field: 'cs-user-agent', aliases, quietHours },
      })).json().alias;
    const remove = (id: string, extra?: string) => app.inject({ method: 'DELETE', url: url(id, extra), headers: s.headers });
    const stored = () => db.selectFrom('sigma_field_aliases').selectAll().where('organization_id', '=', s.orgId).execute();

    const off = await put([]);
    await runJob(s);
    expect(await events(s)).toHaveLength(0);

    expect((await remove(off.id)).statusCode).toBe(204);
    const listed = (await app.inject({ method: 'GET', url: `${BASE}/aliases?organizationId=${s.orgId}`, headers: s.headers })).json();
    expect(listed.aliases).toEqual([]);
    expect((await remove(off.id)).statusCode).toBe(404);
    await runJob(s);
    expect(await events(s)).toMatchObject([{ grouping_state: 'apart', grouping_key: null }]);
    expect(queueAdd).not.toHaveBeenCalled();

    // Once the period is over they count, and the row goes with the next change.
    await db.updateTable('sigma_field_aliases').set({ quiet_until: minutesAgo(1) }).where('organization_id', '=', s.orgId).execute();
    await runJob(s);
    expect((await events(s))[1].grouping_key).not.toBeNull();
    const same = await put(['user_agent', 'http_user_agent', 'user_agent.original', 'http.user_agent', 'userAgent'], 24);
    expect(same.quietUntil).toBeNull();
    // Nothing comes back that was not in use: gone at once. So is one deleted without a quiet period.
    await remove(same.id);
    expect(await stored()).toEqual([]);
    await remove((await put([])).id, '&quietHours=0');
    expect(await stored()).toEqual([]);
  });

  it('lets members read and only owners and admins change, inside their organization', async () => {
    const s = await setup();
    const other = await setup();
    const member = await createOrgMemberWithSession(s.orgId, 'member');
    const mine = (await createMapping(s)).json().mappings[0];

    const list = await app.inject({ method: 'GET', url: `${BASE}/mappings?organizationId=${s.orgId}`, headers: member.headers });
    expect(list.statusCode).toBe(200);
    for (const request of [
      { method: 'POST' as const, url: `${BASE}/mappings`, payload: { organizationId: s.orgId, servicePattern: 'a', targets: WEB_TARGETS } },
      { method: 'POST' as const, url: `${BASE}/preview`, payload: { organizationId: s.orgId, servicePattern: 'a', targets: WEB_TARGETS } },
      { method: 'GET' as const, url: `${BASE}/suggestions?organizationId=${s.orgId}` },
      { method: 'PUT' as const, url: `${BASE}/aliases`, payload: { organizationId: s.orgId, field: 'a', aliases: [] } },
      { method: 'PATCH' as const, url: `${BASE}/mappings/${mine.id}`, payload: { organizationId: s.orgId, quietHours: 0 } },
      { method: 'DELETE' as const, url: `${BASE}/mappings/${mine.id}?organizationId=${s.orgId}` },
      { method: 'POST' as const, url: '/api/v1/sigma/readiness/recompute', payload: { organizationId: s.orgId } },
    ]) {
      const response = await app.inject({ ...request, headers: member.headers });
      expect([request.url, response.statusCode]).toEqual([request.url, 403]);
    }

    const foreign = await app.inject({ method: 'GET', url: `${BASE}/mappings?organizationId=${s.orgId}`, headers: other.headers });
    expect(foreign.statusCode).toBe(403);
    const cross = await app.inject({ method: 'DELETE', url: `${BASE}/mappings/${mine.id}?organizationId=${other.orgId}`, headers: other.headers });
    expect(cross.statusCode).toBe(404);
    expect((await createMapping(other, { projectId: s.projectId })).statusCode).toBe(404);

    // Another organization's mapping changes nothing.
    await runJob(other);
    expect(await events(other)).toHaveLength(0);
  });

  it('computes "can it match" per project, finding a quiet source next to a busy one', async () => {
    const s = await setup();
    const second = await createTestProject({ organizationId: s.orgId, userId: s.user.id });
    const audit = await createTestSigmaRule({
      organizationId: s.orgId, title: 'audio',
      logsource: { product: 'linux', service: 'auditd' },
      detection: { selection: { type: 'EXECVE', a0: 'arecord' }, condition: 'selection' },
    });
    await createTestLog({ projectId: s.projectId, service: 'auditd', metadata: { product: 'linux', type: 'SYSCALL', a0: 'x' }, time: minutesAgo(5000) });
    await db.insertInto('logs').values(
      Array.from({ length: 1500 }, (_, i) => ({
        project_id: s.projectId, service: 'api', level: 'info' as const, message: 'busy', metadata: { user_id: i }, time: minutesAgo(1),
      }))
    ).execute();
    await createTestLog({ projectId: s.projectId, service: 'nginx', metadata: { http_method: 'GET' } });

    await computeProjectReadiness(s.orgId, s.projectId);
    const state = async () => new Map((await readinessForProject(s.orgId, s.projectId)).map((r) => [r.ruleId, r]));
    expect((await state()).get(audit.id)).toMatchObject({ state: 'can_match', missing: [] });
    expect((await state()).get(s.rule.id)).toMatchObject({ state: 'no_logs' });

    await createMapping(s);
    expect(await runDueReadiness({ pauseMs: 0, maxProjects: 1000 })).toBeGreaterThan(0);
    expect((await state()).get(s.rule.id)).toMatchObject({ state: 'missing_fields', missing: ['cs-user-agent'] });
    expect(await runDueReadiness({ pauseMs: 0, maxProjects: 1000 })).toBe(0);
    expect((await readinessForProject(s.orgId, second.id)).map((r) => r.state)).toEqual(['no_logs', 'no_logs']);

    const all = (await app.inject({ method: 'GET', url: `/api/v1/sigma/readiness?organizationId=${s.orgId}`, headers: s.headers })).json();
    expect(all.rules.find((r: any) => r.ruleId === audit.id)).toMatchObject({ state: 'can_match', projects: 1, totalProjects: 2 });
    expect(all.counts).toMatchObject({ can_match: 1, missing_fields: 1 });

    const listed = async (query: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/sigma/rules?organizationId=${s.orgId}&page=1&${query}`, headers: s.headers })).json();
    expect((await listed('readiness=can_match')).rules.map((r: any) => r.id)).toEqual([audit.id]);
    expect((await listed('readiness=no_logs')).rules).toEqual([]);
    expect((await listed(`readiness=no_logs&projectId=${second.id}`)).total).toBe(2);
    expect((await listed('readiness=missing_fields')).rules[0].readiness).toMatchObject({
      state: 'missing_fields', missing: ['cs-user-agent'],
    });
  });

  it('stores, lists, filters, counts and exports every readiness there is', async () => {
    const check = await sql<{ def: string }>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'sigma_rule_readiness'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%can_match%'`.execute(db);
    const allowed = [...check.rows[0].def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(allowed.sort()).toEqual([...SIGMA_READINESS_STATES].sort());

    const s = await setup();
    const get = async (path: string) =>
      (await app.inject({ method: 'GET', url: `/api/v1/sigma/${path}organizationId=${s.orgId}`, headers: s.headers })).json();
    const ids = new Map<string, string>();
    for (const state of SIGMA_READINESS_STATES) {
      const rule = await createTestSigmaRule({ organizationId: s.orgId, title: `is ${state}` });
      ids.set(state, rule.id);
      await db.insertInto('sigma_rule_readiness')
        .values({ sigma_rule_id: rule.id, project_id: s.projectId, organization_id: s.orgId, state }).execute();
    }
    expect((await get('readiness?')).counts).toEqual(Object.fromEntries(SIGMA_READINESS_STATES.map((state) => [state, 1])));
    const csv = await rulesCsv({ organizationId: s.orgId });
    for (const [state, id] of ids) {
      expect((await get(`rules?page=1&readiness=${state}&`)).rules.map((r: any) => [r.id, r.readiness.state])).toEqual([[id, state]]);
      expect(csv.split('\n').find((line) => line.includes(`is ${state}`)), state).toContain(`,"${state}",`);
    }
  });

  it('stays quick with 3,000 rules and 200 services', async () => {
    const s = await setup();
    const fields = ['cs-user-agent', 'cs-method', 'CommandLine', 'eventName', 'a0'];
    for (let start = 0; start < 3000; start += 500) {
      await db.insertInto('sigma_rules').values(
        Array.from({ length: 500 }, (_, i) => ({
          organization_id: s.orgId, title: `rule ${start + i}`, level: 'medium', status: 'stable',
          logsource: (i % 2 ? { category: 'webserver' } : {}) as any,
          detection: { selection: { [`${fields[i % 5]}|contains`]: 'x' }, condition: 'selection' } as any,
          email_recipients: [], conversion_status: 'success', support_version: 1,
        }))
      ).execute();
    }
    await db.insertInto('logs').values(
      Array.from({ length: 200 }, (_, i) => ({
        project_id: s.projectId, service: `nginx-${i}`, level: 'info' as const, message: 'm',
        metadata: { http_method: 'GET', user_agent: 'curl', deep: { a: { b: 1 } } }, time: minutesAgo(i),
      }))
    ).execute();
    await createMapping(s);

    let started = Date.now();
    await computeProjectReadiness(s.orgId, s.projectId);
    console.log(`[measure] readiness of 3000 rules x 200 services: ${Date.now() - started} ms`);
    expect(await readinessForProject(s.orgId, s.projectId)).toHaveLength(3001);

    started = Date.now();
    const page = await app.inject({
      method: 'GET', headers: s.headers,
      url: `/api/v1/sigma/rules?organizationId=${s.orgId}&page=1&pageSize=100&readiness=can_match`,
    });
    console.log(`[measure] rules page filtered by readiness: ${Date.now() - started} ms`);
    expect(page.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(3000);

    started = Date.now();
    const preview = await app.inject({
      method: 'POST', url: `${BASE}/preview`, headers: s.headers,
      payload: { organizationId: s.orgId, servicePattern: '*', targets: [{ product: 'linux' }] },
    });
    console.log(`[measure] preview over 200 services: ${Date.now() - started} ms, ${preview.body.slice(0, 200)}`);
    expect(preview.statusCode).toBe(200);
  }, 180_000);
});
