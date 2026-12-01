import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'crypto';
import { build } from '../../server.js';
import { db } from '../../database/index.js';
import { hooks } from '../../hooks/index.js';
import { accessTokensService } from '../../modules/access-tokens/service.js';
import {
  truncateAllTables,
  createTestUser,
  createTestOrganization,
  createTestProject,
  createTestApiKey,
  createTestLog,
  createTestTrace,
  createTestSpan,
  createTestAlertRule,
} from '../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const ALL_SCOPES = ['logs', 'traces', 'alerts'] as const;
// Earliest start the tools accept: the 31 day cap applies to every window.
const FROM = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

type Headers = Record<string, string>;
type Scope = (typeof ALL_SCOPES)[number];

/** Everything seeded for one project, each piece carrying a distinctive marker. */
interface ProjectSeed {
  key: string;
  id: string;
  orgId: string;
  apiKey: string;
  logId: string;
  traceId: string;
  ruleId: string;
  /** Strings that must never reach a credential that cannot read this project. */
  markers: string[];
}

interface OrgSeed {
  id: string;
  ownerId: string;
  orgWideRuleId: string;
  /** Strings of the organization-wide rule. */
  orgWideMarkers: string[];
}

describe('MCP isolation: no credential reads outside its grant', () => {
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
  afterEach(() => {
    hooks.clear();
  });

  // ---------------------------------------------------------------- plumbing

  async function post(headers: Headers, payload: unknown) {
    return app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...headers },
      payload: JSON.stringify(payload),
    });
  }

  /** One tools/call. Returns the raw response text whatever shape a failure took. */
  async function call(headers: Headers, name: string, args: Record<string, unknown> = {}) {
    const res = await post(headers, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    if (body.error) return { isError: true, text: JSON.stringify(body.error), data: null as any };
    const text: string = body.result.content[0].text;
    const isError = body.result.isError === true;
    return { isError, text, data: isError ? null : (JSON.parse(text) as any) };
  }

  async function seedOrg(tag: string, projectTags: string[]) {
    const owner = await createTestUser({ email: `owner-${tag}-${randomUUID()}@example.com` });
    const org = await createTestOrganization({
      ownerId: owner.id,
      name: `ZZORG${tag}`,
      slug: `zz-org-${tag}-${randomUUID().slice(0, 8)}`,
    });
    const projects: Record<string, ProjectSeed> = {};
    for (const p of projectTags) {
      const key = `${tag}${p}`;
      const project = await createTestProject({ organizationId: org.id, userId: owner.id, name: `ZZPROJ${key}` });
      const apiKey = await createTestApiKey({ projectId: project.id });
      const logMarker = `ZZLOG${key}`;
      const svcMarker = `ZZSVC${key}`;
      const traceSvcMarker = `ZZTRCSVC${key}`;
      const ruleMarker = `ZZRULE${key}`;
      const log = await createTestLog({ projectId: project.id, message: logMarker, service: svcMarker, level: 'error' });
      const traceId = randomUUID().replace(/-/g, '');
      await createTestTrace({
        projectId: project.id,
        organizationId: org.id,
        traceId,
        serviceName: traceSvcMarker,
        rootServiceName: traceSvcMarker,
        rootOperationName: `ZZOP${key}`,
      });
      await createTestSpan({ projectId: project.id, organizationId: org.id, traceId, serviceName: traceSvcMarker });
      await createTestLog({ projectId: project.id, trace_id: traceId, message: `ZZTRACELOG${key}`, service: svcMarker });
      const rule = await createTestAlertRule({ organizationId: org.id, projectId: project.id, name: ruleMarker });
      await db
        .updateTable('alert_rules')
        .set({ webhook_url: `https://ZZHOOK${key}.example.com/h` })
        .where('id', '=', rule.id)
        .execute();
      await db.insertInto('alert_history').values({ rule_id: rule.id, triggered_at: new Date(), log_count: 5 }).execute();
      projects[p] = {
        key,
        id: project.id,
        orgId: org.id,
        apiKey: apiKey.plainKey,
        logId: log.id,
        traceId,
        ruleId: rule.id,
        markers: [
          logMarker, svcMarker, traceSvcMarker, `ZZOP${key}`, `ZZTRACELOG${key}`, ruleMarker,
          `ZZPROJ${key}`, project.id, traceId, log.id,
        ],
      };
    }
    const wideMarker = `ZZRULE${tag}ORGWIDE`;
    const wide = await createTestAlertRule({ organizationId: org.id, projectId: null, name: wideMarker });
    await db
      .updateTable('alert_rules')
      .set({ webhook_url: `https://ZZHOOK${tag}ORGWIDE.example.com/h` })
      .where('id', '=', wide.id)
      .execute();
    await db.insertInto('alert_history').values({ rule_id: wide.id, triggered_at: new Date(), log_count: 777 }).execute();
    const orgSeed: OrgSeed = { id: org.id, ownerId: owner.id, orgWideRuleId: wide.id, orgWideMarkers: [wideMarker] };
    return { org: orgSeed, projects };
  }

  /** Two organizations: A with A1 and A2, B with B1. */
  async function seedTenants() {
    const a = await seedOrg('A', ['1', '2']);
    const b = await seedOrg('B', ['1']);
    return { orgA: a.org, orgB: b.org, A1: a.projects['1'], A2: a.projects['2'], B1: b.projects['1'] };
  }
  type Tenants = Awaited<ReturnType<typeof seedTenants>>;

  async function orgToken(
    orgId: string,
    createdBy: string,
    over: { scopes?: Scope[]; allProjects?: boolean; projectIds?: string[]; expiresAt?: Date | null } = {},
  ) {
    const { token, record } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: orgId,
      userId: null,
      createdBy,
      name: 't',
      scopes: over.scopes ?? [...ALL_SCOPES],
      allProjects: over.allProjects ?? false,
      projectIds: over.projectIds ?? [],
      expiresAt: over.expiresAt ?? null,
    });
    return { headers: { authorization: `Bearer ${token}` } as Headers, token, id: record.id };
  }

  async function personalToken(
    userId: string,
    over: { allProjects?: boolean; projectIds?: string[]; scopes?: Scope[] } = {},
  ) {
    const { token, record } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId,
      createdBy: userId,
      name: 'p',
      scopes: over.scopes ?? [...ALL_SCOPES],
      allProjects: over.allProjects ?? true,
      projectIds: over.projectIds ?? [],
      expiresAt: null,
    });
    return { headers: { authorization: `Bearer ${token}` } as Headers, token, id: record.id };
  }

  interface CallRecord {
    tool: string;
    selector: string | undefined;
    seed: ProjectSeed | null;
    isError: boolean;
    text: string;
  }

  /**
   * Calls every tool against every project selector (none, each seeded project,
   * a random uuid) and with each seeded log and trace id. Every call is checked
   * on its own: a call inside `reach` must succeed and return its own tool's
   * marker, a call outside it must fail. Returns all response texts, for the
   * caller's absence checks.
   */
  async function battery(headers: Headers, t: Tenants, reach: ProjectSeed[]): Promise<string> {
    const selectors: Array<string | undefined> = [undefined, t.A1.id, t.A2.id, t.B1.id, randomUUID()];
    const records: CallRecord[] = [];
    const run = async (tool: string, selector: string | undefined, seed: ProjectSeed | null, args: Record<string, unknown>) => {
      const r = await call(headers, tool, { ...(selector === undefined ? {} : { projectId: selector }), ...args });
      records.push({ tool, selector, seed, isError: r.isError, text: r.text });
    };
    for (const selector of selectors) {
      await run('search_logs', selector, null, { from: FROM });
      await run('list_services', selector, null, {});
      await run('top_errors', selector, null, {});
      await run('search_traces', selector, null, { from: FROM });
      await run('list_alert_rules', selector, null, {});
      await run('get_alert_history', selector, null, {});
      for (const seed of [t.A1, t.A2, t.B1]) {
        await run('get_log', selector, seed, { logId: seed.logId });
        await run('get_log_context', selector, seed, { logId: seed.logId });
        await run('get_trace', selector, seed, { traceId: seed.traceId });
      }
    }

    const reachIds = new Set(reach.map((p) => p.id));
    for (const r of records) {
      const label = `${r.tool} selector=${r.selector ?? 'none'} seed=${r.seed?.key ?? '-'}`;
      // Without a projectId a credential reaching exactly one project uses it; alert tools span all reachable.
      const effective = r.selector !== undefined ? r.selector : reach.length === 1 ? reach[0].id : undefined;
      const project = reach.find((p) => p.id === effective);
      const alertSpan = (r.tool === 'list_alert_rules' || r.tool === 'get_alert_history') && r.selector === undefined;

      if (alertSpan) {
        expect(r.isError, label).toBe(false);
        for (const p of reach) expect(r.text, label).toContain(p.ruleId);
        continue;
      }
      const inReach = project !== undefined && reachIds.has(project.id) && (r.seed === null || r.seed.id === project.id);
      expect(r.isError, `${label}: ${r.text.slice(0, 200)}`).toBe(!inReach);
      if (!inReach || project === undefined) continue;

      const key = project.key;
      const own: Record<string, string> = {
        search_logs: `ZZLOG${key}`,
        list_services: `ZZSVC${key}`,
        top_errors: `ZZLOG${key}`,
        search_traces: `ZZOP${key}`,
        list_alert_rules: project.ruleId,
        get_alert_history: project.ruleId,
        get_log: `ZZLOG${key}`,
        get_trace: `ZZTRCSVC${key}`,
      };
      if (r.tool === 'get_log_context') {
        expect(r.text, label).toMatch(new RegExp(`ZZ(TRACE)?LOG${key}`));
      } else {
        expect(r.text, label).toContain(own[r.tool]);
      }
    }

    const projects = await call(headers, 'list_projects');
    expect(projects.isError).toBe(false);
    expect(ids(projects.data.projects)).toEqual(reach.map((p) => p.id).sort());
    for (const p of reach) expect(projects.text).toContain(`ZZPROJ${p.key}`);
    return [...records.map((r) => r.text), projects.text].join('\n');
  }

  function expectNoMarkers(text: string, forbidden: string[]) {
    for (const marker of forbidden) {
      expect(text, `leaked ${marker}`).not.toContain(marker);
    }
  }

  /** Webhook targets are never shown to anyone. */
  function expectNoWebhooks(text: string) {
    expect(text).not.toContain('ZZHOOK');
    expect(text).not.toContain('.example.com/h');
  }

  /**
   * A project that exists but is out of reach answers exactly like one that does
   * not exist. Each tool also gets one in-reach call with the same arguments
   * (against `control`), so a failure of argument validation cannot pass for isolation.
   */
  async function expectIndistinguishableFromUnknown(headers: Headers, unreachable: ProjectSeed[], control: ProjectSeed) {
    const tools: Array<[string, (p: ProjectSeed) => Record<string, unknown>]> = [
      ['search_logs', () => ({})],
      ['list_services', () => ({})],
      ['top_errors', () => ({})],
      ['search_traces', () => ({ from: FROM })],
      ['list_alert_rules', () => ({})],
      ['get_alert_history', () => ({})],
      ['get_log', (p) => ({ logId: p.logId })],
      ['get_log_context', (p) => ({ logId: p.logId })],
      ['get_trace', (p) => ({ traceId: p.traceId })],
    ];
    for (const [name, extra] of tools) {
      const ok = await call(headers, name, { projectId: control.id, ...extra(control) });
      expect(ok.isError, `${name} control on ${control.key}: ${ok.text}`).toBe(false);
    }
    for (const seed of unreachable) {
      for (const [name, extra] of tools) {
        const foreign = await call(headers, name, { projectId: seed.id, ...extra(seed) });
        const unknown = await call(headers, name, { projectId: randomUUID(), ...extra(seed) });
        expect(foreign.isError, `${name} on ${seed.key}`).toBe(true);
        expect(foreign.text, `${name} on ${seed.key}`).toBe(unknown.text);
      }
    }
  }

  const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

  // ------------------------------------------------------------- credentials

  describe('full API key of A1', () => {
    it('reaches only A1: no marker of A2, B1 or the B organization-wide rule', async () => {
      const t = await seedTenants();
      const text = await battery({ 'x-api-key': t.A1.apiKey }, t, [t.A1]);
      expectNoMarkers(text, [...t.A2.markers, ...t.B1.markers, ...t.orgB.orgWideMarkers]);
      expectNoWebhooks(text);
    });

    it('answers a foreign projectId exactly like a random uuid', async () => {
      const t = await seedTenants();
      await expectIndistinguishableFromUnknown({ 'x-api-key': t.A1.apiKey }, [t.A2, t.B1], t.A1);
    });

    it('sees the A organization-wide rule with its count redacted, never the B one', async () => {
      const t = await seedTenants();
      const h = { 'x-api-key': t.A1.apiKey };
      const rules = await call(h, 'list_alert_rules');
      expect(ids(rules.data.rules)).toEqual([t.A1.ruleId, t.orgA.orgWideRuleId].sort());
      const history = await call(h, 'get_alert_history');
      const wide = history.data.history.find((r: { ruleId: string }) => r.ruleId === t.orgA.orgWideRuleId);
      expect(wide.valueRedacted).toBe(true);
      expect(wide.value).toBeNull();
      expect(history.data.history.map((r: { value: number | null }) => r.value)).not.toContain(777);
      expect(history.text).not.toContain(t.orgB.orgWideRuleId);
    });

    it('get_log with a log id of A2 and projectId A1 is not found', async () => {
      const t = await seedTenants();
      const h = { 'x-api-key': t.A1.apiKey };
      const own = await call(h, 'get_log', { projectId: t.A1.id, logId: t.A1.logId });
      expect(own.isError).toBe(false);
      expect(own.text).toContain('ZZLOGA1');
      const log = await call(h, 'get_log', { projectId: t.A1.id, logId: t.A2.logId });
      expect(log.isError).toBe(true);
      expect(log.text).not.toContain('ZZLOGA2');
      const around = await call(h, 'get_log_context', { projectId: t.A1.id, logId: t.A2.logId });
      expect(around.isError).toBe(true);
      expect(around.text).not.toContain('ZZLOGA2');
    });

    it('get_trace with a trace id of B1 and no projectId is not found', async () => {
      const t = await seedTenants();
      const h = { 'x-api-key': t.A1.apiKey };
      const own = await call(h, 'get_trace', { traceId: t.A1.traceId });
      expect(own.isError).toBe(false);
      expect(own.text).toContain('ZZTRCSVCA1');
      const r = await call(h, 'get_trace', { traceId: t.B1.traceId });
      expect(r.isError).toBe(true);
      expectNoMarkers(r.text, t.B1.markers);
    });
  });

  describe('organization token on A limited to A1, all scopes', () => {
    it('reaches only A1', async () => {
      const t = await seedTenants();
      const { headers } = await orgToken(t.orgA.id, t.orgA.ownerId, { projectIds: [t.A1.id] });
      const text = await battery(headers, t, [t.A1]);
      expectNoMarkers(text, [...t.A2.markers, ...t.B1.markers, ...t.orgB.orgWideMarkers]);
      expectNoWebhooks(text);
      await expectIndistinguishableFromUnknown(headers, [t.A2, t.B1], t.A1);
    });

    it('sees the organization-wide rule redacted and never B rules', async () => {
      const t = await seedTenants();
      const { headers } = await orgToken(t.orgA.id, t.orgA.ownerId, { projectIds: [t.A1.id] });
      const rules = await call(headers, 'list_alert_rules');
      expect(ids(rules.data.rules)).toEqual([t.A1.ruleId, t.orgA.orgWideRuleId].sort());
      const history = await call(headers, 'get_alert_history');
      const wide = history.data.history.find((r: { ruleId: string }) => r.ruleId === t.orgA.orgWideRuleId);
      expect(wide.valueRedacted).toBe(true);
      expect(history.text).not.toContain(t.orgB.orgWideRuleId);
      expect(history.text).not.toContain(t.B1.ruleId);
    });

    it('get_log of A2 under projectId A1 and get_trace of B1 without projectId are not found', async () => {
      const t = await seedTenants();
      const { headers } = await orgToken(t.orgA.id, t.orgA.ownerId, { projectIds: [t.A1.id] });
      const log = await call(headers, 'get_log', { projectId: t.A1.id, logId: t.A2.logId });
      expect(log.isError).toBe(true);
      const trace = await call(headers, 'get_trace', { traceId: t.B1.traceId });
      expect(trace.isError).toBe(true);
      expectNoMarkers(trace.text, t.B1.markers);
    });
  });

  describe('organization token on A with allProjects', () => {
    it('reaches A1 and A2 and nothing of B', async () => {
      const t = await seedTenants();
      const { headers } = await orgToken(t.orgA.id, t.orgA.ownerId, { allProjects: true });
      const text = await battery(headers, t, [t.A1, t.A2]);
      expectNoMarkers(text, [...t.B1.markers, ...t.orgB.orgWideMarkers]);
      expectNoWebhooks(text);
      await expectIndistinguishableFromUnknown(headers, [t.B1], t.A2);
    });

    it('sees the organization-wide history value unredacted', async () => {
      const t = await seedTenants();
      const { headers } = await orgToken(t.orgA.id, t.orgA.ownerId, { allProjects: true });
      const history = await call(headers, 'get_alert_history');
      const wide = history.data.history.find((r: { ruleId: string }) => r.ruleId === t.orgA.orgWideRuleId);
      expect(wide.valueRedacted).toBe(false);
      expect(wide.value).toBe(777);
      expect(history.data.history.map((r: { ruleId: string }) => r.ruleId)).not.toContain(t.B1.ruleId);
      const rules = await call(headers, 'list_alert_rules');
      expect(ids(rules.data.rules)).not.toContain(t.orgB.orgWideRuleId);
    });
  });

  describe('personal token of a user in A and B', () => {
    async function memberOfBoth(t: Tenants) {
      const user = await createTestUser({ email: `both-${randomUUID()}@example.com` });
      for (const orgId of [t.orgA.id, t.orgB.id]) {
        await db.insertInto('organization_members').values({ user_id: user.id, organization_id: orgId, role: 'member' }).execute();
      }
      return user;
    }

    it('reaches A1, A2 and B1; after removal from B it no longer reaches B1', async () => {
      const t = await seedTenants();
      const user = await memberOfBoth(t);
      const { headers } = await personalToken(user.id, { allProjects: true });

      const before = await call(headers, 'list_projects');
      expect(ids(before.data.projects)).toEqual([t.A1.id, t.A2.id, t.B1.id].sort());
      const reach = await call(headers, 'search_logs', { projectId: t.B1.id, from: FROM });
      expect(reach.isError).toBe(false);
      expect(reach.text).toContain('ZZLOGB1');

      await db
        .deleteFrom('organization_members')
        .where('user_id', '=', user.id)
        .where('organization_id', '=', t.orgB.id)
        .execute();

      const after = await call(headers, 'list_projects');
      expect(ids(after.data.projects)).toEqual([t.A1.id, t.A2.id].sort());
      expect(after.text).not.toContain(t.B1.id);
      const denied = await call(headers, 'search_logs', { projectId: t.B1.id, from: FROM });
      expect(denied.isError).toBe(true);
      expect(denied.text).not.toContain('ZZLOGB1');

      const text = await battery(headers, t, [t.A1, t.A2]);
      expectNoMarkers(text, [...t.B1.markers, ...t.orgB.orgWideMarkers]);
      expectNoWebhooks(text);
      await expectIndistinguishableFromUnknown(headers, [t.B1], t.A1);
    });

    it('a personal token limited to A1 reaches nothing else, even where the user is a member', async () => {
      const t = await seedTenants();
      const user = await memberOfBoth(t);
      const { headers } = await personalToken(user.id, { allProjects: false, projectIds: [t.A1.id] });
      const text = await battery(headers, t, [t.A1]);
      expectNoMarkers(text, [...t.A2.markers, ...t.B1.markers, ...t.orgB.orgWideMarkers]);
      expectNoWebhooks(text);
    });

    it('a user who is a member of neither organization reaches nothing', async () => {
      const t = await seedTenants();
      const stranger = await createTestUser({ email: `stranger-${randomUUID()}@example.com` });
      const { headers } = await personalToken(stranger.id, { allProjects: true });
      const text = await battery(headers, t, []);
      expectNoMarkers(text, [
        ...t.A1.markers, ...t.A2.markers, ...t.B1.markers, ...t.orgA.orgWideMarkers, ...t.orgB.orgWideMarkers,
      ]);
      expect((await call(headers, 'list_projects')).data.projects).toEqual([]);
    });
  });

  describe('personal token spanning two organizations', () => {
    async function seedThree() {
      const a = await seedOrg('A', ['1']);
      const b = await seedOrg('B', ['1']);
      const c = await seedOrg('C', ['1']);
      const user = await createTestUser({ email: `span-${randomUUID()}@example.com` });
      for (const orgId of [a.org.id, b.org.id]) {
        await db.insertInto('organization_members').values({ user_id: user.id, organization_id: orgId, role: 'member' }).execute();
      }
      return { a, b, c, user };
    }

    it('get_alert_history and list_alert_rules return rows of both organizations and of no third', async () => {
      const { a, b, c, user } = await seedThree();
      const { headers } = await personalToken(user.id, { allProjects: true });
      const expected = [
        a.projects['1'].ruleId, a.org.orgWideRuleId, b.projects['1'].ruleId, b.org.orgWideRuleId,
      ].sort();
      const outside = [...c.projects['1'].markers, ...c.org.orgWideMarkers, c.projects['1'].ruleId, c.org.orgWideRuleId];

      const rules = await call(headers, 'list_alert_rules');
      expect(ids(rules.data.rules)).toEqual(expected);
      expectNoMarkers(rules.text, outside);

      const history = await call(headers, 'get_alert_history', { limit: 100 });
      expect(history.data.history.map((r: { ruleId: string }) => r.ruleId).sort()).toEqual(expected);
      expectNoMarkers(history.text, outside);
      // The user reaches every project of both organizations, so org-wide counts are shown.
      for (const row of history.data.history) expect(row.valueRedacted).toBe(false);
    });

    it('a beforeQuery hook sees the right organization id for search_logs in each organization', async () => {
      const { a, b, user } = await seedThree();
      const { headers } = await personalToken(user.id, { allProjects: true });
      const seen: Array<{ organizationId: string | null; projectIds: string[] }> = [];
      hooks.register('beforeQuery', (hookCtx) => {
        seen.push({ organizationId: hookCtx.organizationId, projectIds: hookCtx.projectIds });
      });

      const inA = await call(headers, 'search_logs', { projectId: a.projects['1'].id, from: FROM });
      expect(inA.isError).toBe(false);
      expect(seen.at(-1)).toEqual({ organizationId: a.org.id, projectIds: [a.projects['1'].id] });

      const inB = await call(headers, 'search_logs', { projectId: b.projects['1'].id, from: FROM });
      expect(inB.isError).toBe(false);
      expect(seen.at(-1)).toEqual({ organizationId: b.org.id, projectIds: [b.projects['1'].id] });
      expect(seen).toHaveLength(2);
    });
  });

  // ------------------------------------------------------ credential lifecycle

  describe('credential lifecycle', () => {
    const listBody = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

    it('a revoked organization token gets 401 on the very next request', async () => {
      const t = await seedTenants();
      const { headers, id } = await orgToken(t.orgA.id, t.orgA.ownerId, { allProjects: true });
      expect((await post(headers, listBody)).statusCode).toBe(200);
      expect(await accessTokensService.revokeForOrganization(id, t.orgA.id)).toBe(true);
      const res = await post(headers, listBody);
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('ZZ');
    });

    it('a personal token revoked by its owner gets 401 on the very next request', async () => {
      const t = await seedTenants();
      const { headers, id } = await personalToken(t.orgA.ownerId);
      expect((await post(headers, listBody)).statusCode).toBe(200);
      expect(await accessTokensService.revokeForUser(id, t.orgA.ownerId)).toBe(true);
      expect((await post(headers, listBody)).statusCode).toBe(401);
    });

    it('an expired token gets 401, the same token with a future expiry gets 200', async () => {
      const t = await seedTenants();
      const live = await orgToken(t.orgA.id, t.orgA.ownerId, {
        allProjects: true,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      expect((await post(live.headers, listBody)).statusCode).toBe(200);
      const { headers } = await orgToken(t.orgA.id, t.orgA.ownerId, {
        allProjects: true,
        expiresAt: new Date(Date.now() - 60_000),
      });
      expect((await post(headers, listBody)).statusCode).toBe(401);
    });

    it('the personal token of a disabled user gets 401', async () => {
      const t = await seedTenants();
      const { headers } = await personalToken(t.orgA.ownerId);
      expect((await post(headers, listBody)).statusCode).toBe(200);
      await db.updateTable('users').set({ disabled: true }).where('id', '=', t.orgA.ownerId).execute();
      expect((await post(headers, listBody)).statusCode).toBe(401);
    });

    it('a token that was never issued gets 401', async () => {
      const fake = `lta_${'0'.repeat(64)}`;
      expect((await post({ authorization: `Bearer ${fake}` }, listBody)).statusCode).toBe(401);
    });
  });

  // ------------------------------------------------------------- scopes / REST

  describe('scopes and surfaces', () => {
    it('a token with the traces scope gets data from search_traces', async () => {
      const t = await seedTenants();
      const { headers } = await orgToken(t.orgA.id, t.orgA.ownerId, { projectIds: [t.A1.id], scopes: ['traces'] });
      const r = await call(headers, 'search_traces', { from: FROM });
      expect(r.isError).toBe(false);
      expect(r.text).toContain('ZZOPA1');
      expectNoMarkers(r.text, [...t.A2.markers, ...t.B1.markers]);
    });

    it('a logs-only token calling the trace and alert tools by name gets errors and no data', async () => {
      const t = await seedTenants();
      const { headers } = await orgToken(t.orgA.id, t.orgA.ownerId, { allProjects: true, scopes: ['logs'] });
      const search = await call(headers, 'search_traces', { projectId: t.A1.id, from: FROM });
      expect(search.isError).toBe(true);
      expect(search.text).not.toContain('ZZTRCSVC');
      const trace = await call(headers, 'get_trace', { projectId: t.A1.id, traceId: t.A1.traceId });
      expect(trace.isError).toBe(true);
      expect(trace.text).not.toContain('ZZTRCSVC');
      const rules = await call(headers, 'list_alert_rules', { projectId: t.A1.id });
      expect(rules.isError).toBe(true);
      expect(rules.text).not.toContain('ZZRULE');
    });

    it('an access token sent to a REST endpoint gets 401', async () => {
      const t = await seedTenants();
      const { token } = await orgToken(t.orgA.id, t.orgA.ownerId, { allProjects: true });
      // Control: the same REST call works with a project API key.
      const ok = await app.inject({
        method: 'GET',
        url: `/api/v1/logs?projectId=${t.A1.id}`,
        headers: { 'x-api-key': t.A1.apiKey },
      });
      expect(ok.statusCode).toBe(200);
      for (const headers of [{ authorization: `Bearer ${token}` }, { 'x-api-key': token }]) {
        const res = await app.inject({ method: 'GET', url: `/api/v1/logs?projectId=${t.A1.id}`, headers });
        expect(res.statusCode).toBe(401);
        expect(res.body).not.toContain('ZZLOG');
      }
    });
  });
});
