import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'crypto';

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { build } from '../../server.js';
import { config } from '../../config/index.js';
import { db } from '../../database/index.js';
import { hooks } from '../../hooks/index.js';
import { accessTokensService } from '../../modules/access-tokens/service.js';
import { notificationChannelsService } from '../../modules/notification-channels/service.js';
import { alertsService } from '../../modules/alerts/service.js';
import { integrationsService } from '../../modules/integrations/service.js';
import { incidentNotificationQueue } from '../../queue/jobs/incident-notification.js';
import { __setSafeFetchImpl } from '../../utils/ssrf-guard.js';
import { ACCESS_TOKEN_SCOPES, ACCESS_TOKEN_WRITABLE_SCOPES } from '@logtide/shared';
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
import { createTestSigmaRule } from '../helpers/factories.js';
import { fakeNetwork, json, type SentRequest } from '../modules/integrations/fake-tracker.js';
import { batch, enable } from '../modules/siem/risk/helpers.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const ALL_SCOPES = ['logs', 'traces', 'alerts'] as const;
const EVERY_SCOPE = [...ACCESS_TOKEN_SCOPES];
const WRITABLE_SCOPES = [...ACCESS_TOKEN_WRITABLE_SCOPES];
/** Seeded secrets: none of these may ever appear in any tool output. */
const SECRETS = [
  'ZZHOOK', 'ZZSECRETHOOK', 'ZZROUTINGKEY', 'ZZSIGMAHOOK', 'zzsigmasecret',
  'ZZMONUSER', 'ZZMONPASS', 'ZZMONTOKEN', 'ZZMONHEADER', 'zzmembersecret', 'owner-',
  'zzdetectormail', 'zzexcludedaccount', 'ZZTRACKERTOKEN',
];
const allOutputs: string[] = [];
// Earliest start the tools accept: the 31 day cap applies to every window.
const FROM = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

/** Article the seeded rules are tagged for. */
const ARTICLE = 'Art. 21(2)(i)';

type Headers = Record<string, string>;
type Scope = (typeof ACCESS_TOKEN_SCOPES)[number];

/** Everything seeded for one project, each piece carrying a distinctive marker. */
interface ProjectSeed {
  key: string;
  id: string;
  orgId: string;
  apiKey: string;
  logId: string;
  traceId: string;
  ruleId: string;
  monitorId: string;
  statusIncidentId: string;
  maintenanceId: string;
  hostId: string;
  errorGroupId: string;
  dashboardId: string;
  incidentId: string;
  sessionId: string;
  /** A Sigma rule of the project, with detections, an exception and a compliance tag. */
  projectRuleId: string;
  detectorId: string;
  /** Address the detector asks about. */
  questionIp: string;
  /** Address and account with a risk score. */
  entityIp: string;
  entityUser: string;
  /** Error group that has an issue; errorGroupId has none. */
  linkedGroupId: string;
  /** Repository the issues of the project go to. */
  repo: string;
  /** Strings that must never reach a credential that cannot read this project. */
  markers: string[];
}

interface OrgSeed {
  id: string;
  ownerId: string;
  orgWideRuleId: string;
  sigmaRuleId: string;
  orgWideDetectorId: string;
  savedSearchId: string;
  memberId: string;
  /** Strings of the organization-wide rule. */
  orgWideMarkers: string[];
}

describe('MCP isolation: no credential reads outside its grant', () => {
  let app: FastifyInstance;
  /** What went to the trackers since the seeding. */
  let sent: SentRequest[];
  const mutable = config as { LOGTIDE_ENCRYPTION_KEY?: string };
  const keyBefore = mutable.LOGTIDE_ENCRYPTION_KEY;

  beforeAll(async () => {
    mutable.LOGTIDE_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    vi.spyOn(incidentNotificationQueue, 'add').mockResolvedValue({} as never);
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    __setSafeFetchImpl(null);
    vi.restoreAllMocks();
    mutable.LOGTIDE_ENCRYPTION_KEY = keyBefore;
  });
  beforeEach(async () => {
    await truncateAllTables();
    // A GitHub where every repository exists and every issue can be read and created.
    sent = fakeNetwork((r) => {
      if (r.url.endsWith('/user')) return json(200, { login: 'zz' });
      if (r.url.includes('/user/repos')) return json(200, [{ full_name: 'zz/any', private: true }]);
      const repo = /\/repos\/([^/]+\/[^/]+)/.exec(r.url)?.[1];
      if (r.method === 'POST') {
        return isProbe(r) ? json(422, {}) : json(201, { number: 7, html_url: `https://github.com/${repo}/issues/7` });
      }
      if (/\/issues\/\d+$/.test(r.url)) return json(200, { state: 'open', title: 'an issue' });
      return json(200, { full_name: repo, private: true });
    });
  });
  afterEach(() => {
    hooks.clear();
  });
  afterAll(() => {
    // Whatever any test of this file read, no seeded secret was in it.
    for (const text of allOutputs) for (const secret of SECRETS) expect(text, `leaked ${secret}`).not.toContain(secret);
  });

  // ---------------------------------------------------------------- plumbing

  const isProbe = (r: SentRequest) => JSON.stringify(r.body) === '{}';
  const issuesCreated = () => sent.filter((r) => r.method === 'POST' && !isProbe(r));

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
    if (body.error) {
      allOutputs.push(JSON.stringify(body.error));
      return { isError: true, text: JSON.stringify(body.error), data: null as any };
    }
    const text: string = body.result.content[0].text;
    allOutputs.push(text);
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
    const { id: integrationId } = await integrationsService.create(org.id, owner.id, {
      name: `ZZTRACKER${tag}`,
      credentials: { provider: 'github', token: 'github_pat_ZZTRACKERTOKEN0000000000' },
    });
    const detector = async (projectId: string | null, name: string) =>
      (
        await db
          .insertInto('detectors')
          .values({
            organization_id: org.id,
            project_id: projectId,
            type: 'impossible_travel',
            name,
            state: 'production',
            email_recipients: ['zzdetectormail@example.com'],
            config: JSON.stringify({
              signIns: [{ name: 'SSH', query: 'service:sshd', userFields: ['user'], ipFields: ['ip'], geoField: 'geo' }],
              maxSpeedKmh: 900,
              minDistanceKm: 500,
              excludedUsers: ['zzexcludedaccount'],
              vpnRanges: [],
              officeRanges: [],
            }),
          } as never)
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    const exception = (ruleId: string, ip: string, reason: string) =>
      db
        .insertInto('sigma_rule_exceptions')
        .values({
          organization_id: org.id,
          sigma_rule_id: ruleId,
          conditions: JSON.stringify([{ field: 'entity.ip', operator: 'equals', values: [ip] }]),
          reason,
          expires_at: new Date(Date.now() + 86_400_000),
          last_hit_at: null,
          created_by: owner.id,
        })
        .execute();
    const complianceTag = (ruleId: string) =>
      db
        .insertInto('sigma_rule_compliance_tags')
        .values({ sigma_rule_id: ruleId, organization_id: org.id, framework: 'nis2', control: ARTICLE, status: 'confirmed', origin: 'manual' })
        .execute();
    const projects: Record<string, ProjectSeed> = {};
    for (const p of projectTags) {
      const key = `${tag}${p}`;
      // Three digits, so that no address is the beginning of another.
      const lastByte = 100 + (tag.charCodeAt(0) - 65) * 10 + Number(p);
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
      // The same conversation id in every project: what comes back must be the caller's own.
      await createTestSpan({
        projectId: project.id,
        organizationId: org.id,
        traceId,
        serviceName: traceSvcMarker,
        attributes: {
          'gen_ai.conversation.id': 'zz-conv',
          'gen_ai.operation.name': 'chat',
          'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: `ZZQ${key}` }] }]),
        },
      });
      await createTestLog({ projectId: project.id, trace_id: traceId, message: `ZZTRACELOG${key}`, service: svcMarker });
      const rule = await createTestAlertRule({ organizationId: org.id, projectId: project.id, name: ruleMarker });
      await db
        .updateTable('alert_rules')
        .set({ webhook_url: `https://ZZHOOK${key}.example.com/h` })
        .where('id', '=', rule.id)
        .execute();
      await db.insertInto('alert_history').values({ rule_id: rule.id, triggered_at: new Date(), log_count: 5 }).execute();
      const monitor = await db
        .insertInto('monitors')
        .values({
          organization_id: org.id,
          project_id: project.id,
          name: `ZZMON${key}`,
          type: 'http',
          target: `https://ZZMONUSER:ZZMONPASS@zzmonhost${key}.example.org/path?token=ZZMONTOKEN`,
          http_config: { method: 'GET', expectedStatus: 200, headers: { Authorization: 'Bearer ZZMONHEADER' } },
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('monitor_status')
        .values({ monitor_id: monitor.id, status: 'up', last_checked_at: new Date(), response_time_ms: 120 } as never)
        .execute();
      const statusIncident = await db
        .insertInto('status_incidents')
        .values({ organization_id: org.id, project_id: project.id, title: `ZZSTATUS${key}` } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      const maintenance = await db
        .insertInto('scheduled_maintenances')
        .values({
          organization_id: org.id,
          project_id: project.id,
          title: `ZZMAINT${key}`,
          scheduled_start: new Date(Date.now() + 3600_000),
          scheduled_end: new Date(Date.now() + 7200_000),
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      const host = await db
        .insertInto('hardware_hosts')
        .values({ organization_id: org.id, project_id: project.id, host_name: `ZZHOST${key}` } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      const group = await db
        .insertInto('error_groups')
        .values({
          organization_id: org.id,
          project_id: project.id,
          fingerprint: randomUUID(),
          exception_type: `ZZERR${key}`,
          exception_message: `ZZERRMSG${key}`,
          language: 'nodejs',
          occurrence_count: 3,
          first_seen: new Date(Date.now() - 3600_000),
          last_seen: new Date(),
          affected_services: ['svc-a'],
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      const dashboard = await db
        .insertInto('custom_dashboards')
        .values({
          organization_id: org.id,
          project_id: project.id,
          name: `ZZDASH${key}`,
          schema_version: 2,
          panels: JSON.stringify([
            { id: 'a1', layout: { x: 0, y: 0, w: 4, h: 3 }, config: { type: 'log_table', projectId: project.id, mode: 'snapshot' } },
          ]),
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      const incident = await db
        .insertInto('incidents')
        .values({
          organization_id: org.id,
          project_id: project.id,
          title: `ZZINC${key}`,
          severity: 'high',
          source: 'sigma',
          description: 'desc',
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      const repo = `zz/ZZREPO${key}`;
      await integrationsService.setProjectDestination(org.id, project.id, { integrationId, destinationId: repo, labels: [] });
      const linkedGroup = await db
        .insertInto('error_groups')
        .values({
          organization_id: org.id,
          project_id: project.id,
          fingerprint: randomUUID(),
          exception_type: `ZZLINKED${key}`,
          exception_message: `ZZLINKEDMSG${key}`,
          language: 'nodejs',
          occurrence_count: 1,
          first_seen: new Date(),
          last_seen: new Date(),
          affected_services: ['svc-a'],
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('error_group_issues')
        .values({
          organization_id: org.id,
          error_group_id: linkedGroup.id,
          integration_id: integrationId,
          provider: 'github',
          state: 'linked',
          destination_name: repo,
          issue_key: '#1',
          issue_url: `https://github.com/${repo}/issues/1`,
          issue_scope: repo,
          issue_state: 'open',
          state_checked_at: new Date(),
          created_by: owner.id,
        })
        .execute();

      const projectRule = await createTestSigmaRule({
        organizationId: org.id, projectId: project.id, title: `ZZPRULE${key}`, level: 'low',
      });
      // T1021 is of the rules of projects only: the next steps name them for it.
      await db.updateTable('sigma_rules').set({ mitre_techniques: ['T1110', 'T1021'] }).where('id', '=', projectRule.id).execute();
      await db
        .insertInto('sigma_rule_readiness')
        .values({
          sigma_rule_id: projectRule.id, project_id: project.id, organization_id: org.id, state: 'missing_fields', missing: ['src_ip'],
        } as never)
        .execute();
      await complianceTag(projectRule.id);
      const entityIp = `81.2.69.${lastByte}`;
      const entityUser = `zzaccount${key.toLowerCase()}`;
      const scored = { orgId: org.id, projectId: project.id } as Parameters<typeof batch>[0];
      await enable(scored, { entities: true, users: true });
      await batch(scored, [
        { rule: projectRule, ip: entityIp, metadata: { user: entityUser } },
        { rule: projectRule, ip: entityIp, metadata: { user: entityUser } },
      ]);
      await exception(projectRule.id, entityIp, `ZZEXC${key}`);
      const detectorId = await detector(project.id, `ZZDET${key}`);
      const questionIp = `203.0.113.${lastByte}`;
      await db
        .insertInto('detector_addresses')
        .values({
          organization_id: org.id, detector_id: detectorId, ip: questionIp, status: 'pending', users: 4,
          incident_id: null, last_notice_at: null, decided_by: null, decided_at: null,
        })
        .execute();
      const sessionId = `zz-session-${key}`;
      await db
        .insertInto('logs')
        .values({
          project_id: project.id,
          service: svcMarker,
          level: 'info',
          message: `ZZSESSMSG${key}`,
          time: new Date(),
          session_id: sessionId,
        } as never)
        .execute();
      projects[p] = {
        key,
        id: project.id,
        orgId: org.id,
        apiKey: apiKey.plainKey,
        logId: log.id,
        traceId,
        ruleId: rule.id,
        monitorId: monitor.id,
        statusIncidentId: statusIncident.id,
        maintenanceId: maintenance.id,
        hostId: host.id,
        errorGroupId: group.id,
        dashboardId: dashboard.id,
        incidentId: incident.id,
        sessionId,
        projectRuleId: projectRule.id,
        detectorId,
        questionIp,
        entityIp,
        entityUser,
        linkedGroupId: linkedGroup.id,
        repo,
        markers: [
          `ZZPRULE${key}`, `ZZDET${key}`, `ZZEXC${key}`, `ZZLINKED${key}`, repo, entityIp, entityUser, questionIp,
          projectRule.id, detectorId, linkedGroup.id,
          `ZZMON${key}`, `ZZSTATUS${key}`, `ZZMAINT${key}`, `ZZHOST${key}`, `ZZERR${key}`, `ZZDASH${key}`,
          `ZZINC${key}`, sessionId, monitor.id, statusIncident.id, maintenance.id, host.id, group.id, dashboard.id, incident.id,
          logMarker, svcMarker, traceSvcMarker, `ZZOP${key}`, `ZZTRACELOG${key}`, ruleMarker,
          `ZZPROJ${key}`, project.id, traceId, log.id, `ZZQ${key}`,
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
    // Organization-level secrets: channel config, a Sigma rule's targets, a member's address.
    const channelNames = [`ZZCHAN${tag}HOOK`, `ZZCHAN${tag}PD`, `ZZCHAN${tag}MAIL`];
    await notificationChannelsService.createChannel(org.id, {
      name: channelNames[0],
      type: 'webhook',
      config: { url: `https://ZZSECRETHOOK${tag}.example.com/x`, headers: { 'X-Secret': 'ZZSECRETHOOK' } },
    });
    await notificationChannelsService.createChannel(org.id, {
      name: channelNames[1],
      type: 'pagerduty',
      config: { routingKey: 'ZZROUTINGKEY0123456789abcdef' },
    });
    await notificationChannelsService.createChannel(org.id, {
      name: channelNames[2],
      type: 'email',
      config: { recipients: ['zzsigmasecret-mail@example.com'] },
    });
    const sigma = await db
      .insertInto('sigma_rules')
      .values({
        organization_id: org.id,
        title: `ZZSIGMA${tag}`,
        level: 'high',
        logsource: JSON.stringify({ product: 'linux' }),
        detection: JSON.stringify({ selection: { a: 'b' }, condition: 'selection' }),
        email_recipients: ['zzsigmasecret@example.com'],
        webhook_url: 'https://ZZSIGMAHOOK.example.com/s',
        category: 'security',
        mitre_techniques: ['T1110'],
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    await complianceTag(sigma.id);
    await exception(sigma.id, '192.0.2.1', `ZZWIDEEXC${tag}`);
    const orgWideDetectorId = await detector(null, `ZZWIDEDET${tag}`);
    const member = await createTestUser({
      email: `zzmembersecret-${tag}-${randomUUID().slice(0, 8)}@example.com`,
      name: `ZZMemberName${tag}`,
    });
    await db
      .insertInto('organization_members')
      .values({ user_id: member.id, organization_id: org.id, role: 'member' })
      .execute();
    const firstProject = projects[projectTags[0]];
    const search = await db
      .insertInto('saved_searches')
      .values({
        organization_id: org.id,
        created_by: owner.id,
        name: `ZZSEARCH${tag}`,
        visibility: 'organization',
        state: JSON.stringify({ q: 'level:error', projectIds: [firstProject.id] }),
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    const orgSeed: OrgSeed = {
      id: org.id,
      ownerId: owner.id,
      orgWideRuleId: wide.id,
      sigmaRuleId: sigma.id,
      orgWideDetectorId,
      savedSearchId: search.id,
      memberId: member.id,
      orgWideMarkers: [wideMarker, ...channelNames, `ZZSIGMA${tag}`, `ZZSEARCH${tag}`, `ZZMemberName${tag}`, sigma.id, search.id,
        `ZZWIDEEXC${tag}`, `ZZWIDEDET${tag}`, orgWideDetectorId, `ZZTRACKER${tag}`, integrationId],
    };
    sent.length = 0;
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
    over: { scopes?: Scope[]; writeScopes?: Scope[]; allProjects?: boolean; projectIds?: string[]; expiresAt?: Date | null } = {},
  ) {
    const { token, record } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: orgId,
      userId: null,
      createdBy,
      name: 't',
      scopes: over.scopes ?? [...ALL_SCOPES],
      writeScopes: over.writeScopes ?? [],
      allProjects: over.allProjects ?? false,
      projectIds: over.projectIds ?? [],
      expiresAt: over.expiresAt ?? null,
    });
    return { headers: { authorization: `Bearer ${token}` } as Headers, token, id: record.id };
  }

  async function personalToken(
    userId: string,
    over: { allProjects?: boolean; projectIds?: string[]; scopes?: Scope[]; writeScopes?: Scope[] } = {},
  ) {
    const { token, record } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId,
      createdBy: userId,
      name: 'p',
      scopes: over.scopes ?? [...ALL_SCOPES],
      writeScopes: over.writeScopes ?? [],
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
      await run('log_patterns', selector, null, { from: FROM });
      await run('search_traces', selector, null, { from: FROM });
      await run('search_spans', selector, null, { from: FROM });
      await run('aggregate_spans', selector, null, { from: FROM, groupBy: ['service'] });
      await run('find_slow_traces', selector, null, { from: FROM, operation: 'test-operation' });
      await run('compare_periods', selector, null, { currentFrom: FROM, operation: 'test-operation' });
      await run('get_conversation', selector, null, { from: FROM, id: 'zz-conv' });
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
        log_patterns: `ZZLOG${key}`,
        search_traces: `ZZOP${key}`,
        search_spans: `ZZTRCSVC${key}`,
        aggregate_spans: `ZZTRCSVC${key}`,
        find_slow_traces: `ZZTRCSVC${key}`,
        compare_periods: `ZZTRCSVC${key}`,
        get_conversation: `ZZQ${key}`,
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
      ['log_patterns', () => ({ from: FROM })],
      ['search_traces', () => ({ from: FROM })],
      ['search_spans', () => ({ from: FROM })],
      ['aggregate_spans', () => ({ from: FROM, groupBy: ['service'] })],
      ['find_slow_traces', () => ({ from: FROM, operation: 'test-operation' })],
      ['compare_periods', () => ({ currentFrom: FROM, operation: 'test-operation' })],
      ['get_conversation', () => ({ from: FROM, id: 'zz-conv' })],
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

  // --------------------------------------------------------------- every tool

  /**
   * One entry per tool the server can register. The suite drives its loops from
   * the server's own tools/list for a full-power token and FAILS when a tool is
   * missing here, so a new tool cannot ship without being added to this table.
   * `scope` is the data kind that makes the tool visible; `args` are minimal
   * valid arguments aimed at the given target (a project and its organization).
   */
  interface Target {
    p: ProjectSeed;
    org: OrgSeed;
  }
  interface ToolSpec {
    scope: Scope | 'always' | 'any-write';
    write: boolean;
    args: (t: Target) => Record<string, unknown>;
  }
  const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
  const inTwoHours = () => new Date(Date.now() + 7_200_000).toISOString();
  const proj = (t: Target) => ({ projectId: t.p.id });
  const orgArg = (t: Target) => ({ organizationId: t.org.id });
  const reachArgs = (t: Target) => ({ ...proj(t), ...orgArg(t) });
  const exceptionFor = (p: ProjectSeed, ruleId: string) => ({
    ruleId,
    conditions: [{ field: 'entity.ip', operator: 'equals', values: [p.entityIp] }],
    reason: 'ZZEXCCREATED',
  });
  const TOOLS: Record<string, ToolSpec> = {
    list_projects: { scope: 'always', write: false, args: () => ({}) },
    search_logs: { scope: 'logs', write: false, args: proj },
    get_log: { scope: 'logs', write: false, args: (t) => ({ ...proj(t), logId: t.p.logId }) },
    get_log_context: { scope: 'logs', write: false, args: (t) => ({ ...proj(t), logId: t.p.logId }) },
    list_services: { scope: 'logs', write: false, args: proj },
    top_errors: { scope: 'logs', write: false, args: proj },
    log_patterns: { scope: 'logs', write: false, args: proj },
    wait_for_logs: { scope: 'logs', write: false, args: (t) => ({ ...proj(t), timeoutSeconds: 1 }) },
    find_correlated_logs: { scope: 'logs', write: false, args: (t) => ({ ...proj(t), identifier: t.p.traceId }) },
    search_traces: { scope: 'traces', write: false, args: proj },
    search_spans: { scope: 'traces', write: false, args: proj },
    aggregate_spans: { scope: 'traces', write: false, args: (t) => ({ ...proj(t), groupBy: ['service'] }) },
    find_slow_traces: { scope: 'traces', write: false, args: (t) => ({ ...proj(t), operation: 'test-operation' }) },
    compare_periods: { scope: 'traces', write: false, args: proj },
    get_conversation: { scope: 'traces', write: false, args: (t) => ({ ...proj(t), id: 'zz-conv' }) },
    get_trace: { scope: 'traces', write: false, args: (t) => ({ ...proj(t), traceId: t.p.traceId }) },
    list_alert_rules: { scope: 'alerts', write: false, args: proj },
    get_alert_history: { scope: 'alerts', write: false, args: proj },
    list_notification_channels: { scope: 'alerts', write: false, args: orgArg },
    create_alert_rule: {
      scope: 'alerts',
      write: true,
      args: (t) => ({ ...proj(t), name: 'ZZCREATED', level: ['error'], threshold: 1000, timeWindow: 5 }),
    },
    update_alert_rule: { scope: 'alerts', write: true, args: (t) => ({ ruleId: t.p.ruleId, name: 'ZZRENAMED' }) },
    snooze_alert_rule: { scope: 'alerts', write: true, args: (t) => ({ ruleId: t.p.ruleId, until: inAnHour() }) },
    list_metrics: { scope: 'metrics', write: false, args: proj },
    get_metric_labels: { scope: 'metrics', write: false, args: (t) => ({ ...proj(t), metricName: 'zz.cpu' }) },
    query_metric: {
      scope: 'metrics',
      write: false,
      args: (t) => ({ ...proj(t), metricName: 'zz.cpu', aggregation: 'avg' }),
    },
    metrics_overview: { scope: 'metrics', write: false, args: proj },
    list_error_groups: { scope: 'errors', write: false, args: proj },
    get_error_group: { scope: 'errors', write: false, args: (t) => ({ groupId: t.p.errorGroupId }) },
    get_error_group_logs: { scope: 'errors', write: false, args: (t) => ({ groupId: t.p.errorGroupId }) },
    update_error_group: {
      scope: 'errors',
      write: true,
      args: (t) => ({ groupId: t.p.errorGroupId, action: 'resolve' }),
    },
    create_error_issue: { scope: 'errors', write: true, args: (t) => ({ groupId: t.p.errorGroupId }) },
    link_error_issue: {
      scope: 'errors',
      write: true,
      args: (t) => ({ groupId: t.p.errorGroupId, url: `https://github.com/${t.p.repo}/issues/3` }),
    },
    list_sessions: { scope: 'sessions', write: false, args: proj },
    get_session_events: { scope: 'sessions', write: false, args: (t) => ({ ...proj(t), sessionId: t.p.sessionId }) },
    web_vitals_summary: { scope: 'sessions', write: false, args: proj },
    list_monitors: { scope: 'monitoring', write: false, args: proj },
    get_monitor: { scope: 'monitoring', write: false, args: (t) => ({ ...proj(t), monitorId: t.p.monitorId }) },
    list_status_incidents: { scope: 'monitoring', write: false, args: proj },
    get_status_incident: { scope: 'monitoring', write: false, args: (t) => ({ ...proj(t), incidentId: t.p.statusIncidentId }) },
    list_maintenances: { scope: 'monitoring', write: false, args: proj },
    project_health: { scope: 'monitoring', write: false, args: proj },
    list_hardware_hosts: { scope: 'monitoring', write: false, args: proj },
    get_hardware_host: { scope: 'monitoring', write: false, args: (t) => ({ ...proj(t), hostId: t.p.hostId }) },
    set_monitor_enabled: {
      scope: 'monitoring',
      write: true,
      args: (t) => ({ ...proj(t), monitorId: t.p.monitorId, enabled: false }),
    },
    create_maintenance: {
      scope: 'monitoring',
      write: true,
      args: (t) => ({ ...proj(t), title: 'ZZMAINTCREATED', scheduledStart: inAnHour(), scheduledEnd: inTwoHours() }),
    },
    update_maintenance: {
      scope: 'monitoring',
      write: true,
      args: (t) => ({ ...proj(t), maintenanceId: t.p.maintenanceId, title: 'ZZMAINTRENAMED' }),
    },
    list_dashboards: { scope: 'dashboards', write: false, args: proj },
    get_dashboard: { scope: 'dashboards', write: false, args: (t) => ({ dashboardId: t.p.dashboardId }) },
    list_saved_searches: { scope: 'dashboards', write: false, args: orgArg },
    create_dashboard: { scope: 'dashboards', write: true, args: (t) => ({ ...proj(t), name: 'ZZDASHCREATED' }) },
    add_dashboard_panel: {
      scope: 'dashboards',
      write: true,
      args: (t) => ({ dashboardId: t.p.dashboardId, config: {
          type: 'log_table', title: 'ZZPANEL', source: 'logs', projectId: t.p.id, mode: 'snapshot', timeRange: '24h',
          levels: [], service: null, maxRows: 20, columns: [], builtinColumns: ['time', 'message'], wrapCells: false,
        },
      }),
    },
    create_saved_search: {
      scope: 'dashboards',
      write: true,
      args: (t) => ({ ...orgArg(t), name: 'ZZSEARCHCREATED', state: { q: 'level:error', projectIds: [t.p.id] } }),
    },
    list_incidents: { scope: 'security', write: false, args: proj },
    get_incident: { scope: 'security', write: false, args: (t) => ({ incidentId: t.p.incidentId }) },
    list_detections: { scope: 'security', write: false, args: proj },
    security_overview: { scope: 'security', write: false, args: proj },
    list_sigma_rules: { scope: 'security', write: false, args: proj },
    get_sigma_rule: { scope: 'security', write: false, args: (t) => ({ ruleId: t.org.sigmaRuleId, ...orgArg(t) }) },
    list_detection_packs: { scope: 'security', write: false, args: orgArg },
    update_incident: {
      scope: 'security',
      write: true,
      args: (t) => ({ incidentId: t.p.incidentId, severity: 'critical' }),
    },
    acknowledge_incident: { scope: 'security', write: true, args: (t) => ({ incidentId: t.p.incidentId }) },
    add_incident_comment: {
      scope: 'security',
      write: true,
      args: (t) => ({ incidentId: t.p.incidentId, comment: 'ZZCOMMENT' }),
    },
    set_sigma_rule_enabled: {
      scope: 'security',
      write: true,
      args: (t) => ({ ruleId: t.org.sigmaRuleId, ...orgArg(t), enabled: false }),
    },
    set_sigma_rule_state: {
      scope: 'security',
      write: true,
      args: (t) => ({ ruleId: t.org.sigmaRuleId, ...orgArg(t), state: 'off' }),
    },
    enable_detection_pack: {
      scope: 'security',
      write: true,
      args: (t) => ({ ...orgArg(t), packId: 'startup-reliability' }),
    },
    list_detectors: { scope: 'security', write: false, args: orgArg },
    get_detector: { scope: 'security', write: false, args: (t) => ({ ...orgArg(t), detectorId: t.p.detectorId }) },
    list_entities: { scope: 'security', write: false, args: reachArgs },
    get_entity: { scope: 'security', write: false, args: (t) => ({ ...reachArgs(t), type: 'ip', value: t.p.entityIp }) },
    list_exceptions: { scope: 'security', write: false, args: (t) => ({ ...orgArg(t), ruleId: t.p.projectRuleId }) },
    get_attack_coverage: { scope: 'security', write: false, args: reachArgs },
    get_attack_technique: { scope: 'security', write: false, args: (t) => ({ ...reachArgs(t), technique: 'T1110' }) },
    get_coverage_next_steps: { scope: 'security', write: false, args: reachArgs },
    get_compliance_report: {
      scope: 'security',
      write: false,
      args: (t) => ({ ...reachArgs(t), standard: 'nis2', article: ARTICLE }),
    },
    create_exception: {
      scope: 'security',
      write: true,
      args: (t) => ({ ...orgArg(t), ...exceptionFor(t.p, t.p.projectRuleId) }),
    },
    answer_detector_question: {
      scope: 'security',
      write: true,
      args: (t) => ({ ...orgArg(t), detectorId: t.p.detectorId, address: t.p.questionIp, answer: 'vpn' }),
    },
    list_members: { scope: 'any-write', write: false, args: orgArg },
  };
  const API_KEY_KINDS: string[] = ['logs', 'traces', 'alerts', 'metrics'];

  interface ListedTool {
    name: string;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  }
  async function listTools(headers: Headers): Promise<ListedTool[]> {
    const res = await post(headers, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.statusCode).toBe(200);
    return res.json().result.tools as ListedTool[];
  }

  /** Every row an organization owns in the tables the write tools touch, plus the audit trail. */
  async function snapshot(orgId: string): Promise<string> {
    const out: Record<string, unknown> = {};
    for (const table of [
      'alert_rules', 'monitors', 'error_groups', 'incidents', 'sigma_rules', 'custom_dashboards',
      'saved_searches', 'scheduled_maintenances', 'notification_channels', 'detectors', 'detector_addresses',
      'detection_events', 'sigma_rule_exceptions', 'sigma_rule_compliance_tags', 'organization_detection_settings',
      'issue_integrations', 'project_issue_destinations', 'error_group_issues',
    ]) {
      const rows = await (db as any).selectFrom(table).selectAll().where('organization_id', '=', orgId).execute();
      out[table] = rows.map((r: unknown) => JSON.stringify(r)).sort();
    }
    out.comments = (await db.selectFrom('incident_comments').selectAll().execute()).length;
    // Confirm codes waiting for the owner: a refused call makes none and uses none up.
    out.codes = (
      await db
        .selectFrom('stream_tickets')
        .innerJoin('organizations', 'organizations.owner_id', 'stream_tickets.user_id')
        .select('ticket')
        .where('organizations.id', '=', orgId)
        .orderBy('ticket')
        .execute()
    ).map((r) => r.ticket);
    out.audit = (await db.selectFrom('audit_log').selectAll().where('organization_id', '=', orgId).execute()).length;
    return JSON.stringify(out);
  }

  const writeTools = Object.entries(TOOLS).filter(([, s]) => s.write).map(([n]) => n);

  describe('registry guard', () => {
    it('every tool a full-power token lists is in the suite table, annotated, and none deletes', async () => {
      const t = await seedTenants();
      const { headers } = await personalToken(t.orgA.ownerId, {
        scopes: EVERY_SCOPE,
        writeScopes: WRITABLE_SCOPES,
      });
      const tools = await listTools(headers);
      const names = tools.map((x) => x.name);
      expect(new Set(names).size).toBe(names.length);

      for (const tool of tools) {
        const spec = TOOLS[tool.name];
        expect(spec, `tool ${tool.name} is not in the TOOLS table of the isolation suite: add it`).toBeDefined();
        expect(typeof tool.annotations?.readOnlyHint, `${tool.name} needs annotations.readOnlyHint`).toBe('boolean');
        expect(tool.annotations?.readOnlyHint, `${tool.name} readOnlyHint disagrees with the table`).toBe(!spec.write);
        expect(tool.annotations?.destructiveHint, `${tool.name} must not be destructive`).not.toBe(true);
        expect(tool.name, `${tool.name}: no tool deletes or removes`).not.toMatch(/^(delete|remove)_/);
      }
      for (const name of Object.keys(TOOLS)) {
        expect(names, `table entry ${name} is not registered`).toContain(name);
      }
      // The disabling of a detection pack deletes history and stays out of MCP.
      expect(names).not.toContain('set_detection_pack_enabled');
    });

    it('an organization token lists the same tools as a personal one with the same grants', async () => {
      const t = await seedTenants();
      const personal = await personalToken(t.orgA.ownerId, { scopes: EVERY_SCOPE, writeScopes: WRITABLE_SCOPES });
      const org = await orgToken(t.orgA.id, t.orgA.ownerId, {
        allProjects: true,
        scopes: EVERY_SCOPE,
        writeScopes: WRITABLE_SCOPES,
      });
      const a = (await listTools(personal.headers)).map((x) => x.name).sort();
      const b = (await listTools(org.headers)).map((x) => x.name).sort();
      expect(b).toEqual(a);
    });
  });

  describe('a token of another organization, on every tool', () => {
    for (const kind of ['organization', 'personal'] as const) {
      it(`${kind} token of B, aimed at the ids of A, gets no data and changes nothing`, async () => {
        const t = await seedTenants();
        const { headers } =
          kind === 'organization'
            ? await orgToken(t.orgB.id, t.orgB.ownerId, {
                allProjects: true, scopes: EVERY_SCOPE, writeScopes: WRITABLE_SCOPES,
              })
            : await personalToken(t.orgB.ownerId, { scopes: EVERY_SCOPE, writeScopes: WRITABLE_SCOPES });
        const before = await snapshot(t.orgA.id);
        const forbidden = [...t.A1.markers, ...t.A2.markers, ...t.orgA.orgWideMarkers, t.orgA.id, t.orgA.ownerId, t.A1.ruleId];
        const target: Target = { p: t.A1, org: t.orgA };

        for (const tool of await listTools(headers)) {
          const spec = TOOLS[tool.name];
          expect(spec, `${tool.name} missing from the table`).toBeDefined();
          const r = await call(headers, tool.name, spec.args(target));
          expectNoMarkers(r.text, forbidden);
          if (tool.name !== 'list_projects') {
            expect(r.isError, `${tool.name} must refuse the ids of another organization: ${r.text.slice(0, 200)}`).toBe(true);
          }
        }
        expect(await snapshot(t.orgA.id)).toBe(before);
        expect(sent).toEqual([]);
      });
    }
  });

  describe('detectors, scores, exceptions, coverage and issues', () => {
    const everything = { scopes: EVERY_SCOPE, writeScopes: WRITABLE_SCOPES };
    const tokenOf = (kind: 'organization' | 'personal', org: OrgSeed, projectIds?: string[]) => {
      const over = { ...everything, allProjects: !projectIds, projectIds: projectIds ?? [] };
      return kind === 'organization' ? orgToken(org.id, org.ownerId, over) : personalToken(org.ownerId, over);
    };
    /** Reads with something of the project in the answer, by the arguments that say where to look. */
    const READS: Array<[string, Record<string, unknown>, (p: ProjectSeed) => string]> = [
      ['list_detectors', {}, (p) => p.detectorId],
      ['list_entities', {}, (p) => p.entityIp],
      ['list_entities', { type: 'user' }, (p) => p.entityUser],
      ['list_exceptions', {}, (p) => `ZZEXC${p.key}`],
      ['get_attack_coverage', { tactic: 'credential-access' }, (p) => p.id],
      ['get_attack_technique', { technique: 'T1110' }, (p) => `ZZPRULE${p.key}`],
      ['get_coverage_next_steps', {}, (p) => `ZZPRULE${p.key}`],
      ['get_compliance_report', { standard: 'nis2', article: ARTICLE }, (p) => `ZZPRULE${p.key}`],
    ];
    const BY_PROJECT = READS.filter(([name]) => name !== 'list_detectors' && name !== 'list_exceptions');

    for (const kind of ['organization', 'personal'] as const) {
      it(`${kind} token of B, in its own organization, finds nothing behind the ids of A`, async () => {
        const t = await seedTenants();
        const { headers } = await tokenOf(kind, t.orgB);
        const before = await snapshot(t.orgA.id);
        const beforeB = await snapshot(t.orgB.id);
        const forbidden = [...t.A1.markers, ...t.A2.markers, ...t.orgA.orgWideMarkers, t.orgA.id, t.orgA.ownerId];
        const inB = { organizationId: t.orgB.id };
        const url = `https://github.com/${t.A1.repo}/issues/1`;

        const attacks: Array<[string, (id: string) => Record<string, unknown>, string[]]> = [
          ['get_detector', (id) => ({ ...inB, detectorId: id }), [t.A1.detectorId, t.orgA.orgWideDetectorId]],
          [
            'answer_detector_question',
            (id) => ({ ...inB, detectorId: id, address: t.A1.questionIp, answer: 'office' }),
            [t.A1.detectorId, t.orgA.orgWideDetectorId],
          ],
          ['list_exceptions', (id) => ({ ...inB, ruleId: id }), [t.A1.projectRuleId, t.A1.detectorId, t.orgA.sigmaRuleId]],
          [
            'create_exception',
            (id) => ({ ...inB, ...exceptionFor(t.A1, id) }),
            [t.A1.projectRuleId, t.A1.detectorId, t.orgA.sigmaRuleId, t.orgA.orgWideDetectorId],
          ],
          ['get_error_group', (id) => ({ groupId: id }), [t.A1.linkedGroupId]],
          ['create_error_issue', (id) => ({ groupId: id }), [t.A1.errorGroupId, t.A1.linkedGroupId]],
          ['link_error_issue', (id) => ({ groupId: id, url }), [t.A1.errorGroupId, t.A1.linkedGroupId]],
        ];
        for (const [name, args, targets] of attacks) {
          const unknown = await call(headers, name, args(randomUUID()));
          expect(unknown.isError, name).toBe(true);
          for (const id of targets) {
            const r = await call(headers, name, args(id));
            expect(r.isError, name).toBe(true);
            expect(r.text, name).toBe(unknown.text);
          }
        }

        // Its own detector does not know the address the one of A asks about.
        const ask = (address: string) =>
          call(headers, 'answer_detector_question', { ...inB, detectorId: t.B1.detectorId, address, answer: 'attack' });
        const asked = await ask(t.A1.questionIp);
        expect(asked.isError).toBe(true);
        expect(asked.text).toBe((await ask('203.0.113.250')).text);

        // The score of A does not follow the address or the account.
        for (const [type, value] of [['ip', t.A1.entityIp], ['user', t.A1.entityUser]]) {
          const r = await call(headers, 'get_entity', { projectId: t.B1.id, type, value });
          expect(r.isError, r.text).toBe(false);
          expect(r.data).toMatchObject({ entity: { score: 0, why: [] }, incidents: [] });
          expectNoMarkers(r.text, forbidden.filter((m) => m !== value));
          expect((await call(headers, 'list_entities', { ...inB, search: value })).data).toMatchObject({ total: 0, entities: [] });
        }

        // The lists answer with what is of B, and one id of A among the arguments changes nothing.
        for (const [name, extra, own] of READS) {
          const r = await call(headers, name, { ...inB, projectId: undefined, ...extra });
          expect(r.isError, `${name}: ${r.text.slice(0, 200)}`).toBe(false);
          if (name !== 'get_attack_coverage') expect(r.text, name).toContain(own(t.B1));
          expectNoMarkers(r.text, forbidden);
        }
        for (const [name, extra, own] of BY_PROJECT) {
          const mixed = await call(headers, name, { ...extra, projectId: t.A1.id, organizationId: t.orgB.id });
          expect(mixed.isError, name).toBe(true);
          expectNoMarkers(mixed.text, forbidden);
          const other = await call(headers, name, { ...extra, projectId: t.B1.id, organizationId: t.orgA.id });
          if (!other.isError) expect(other.text, name).toContain(own(t.B1));
          expectNoMarkers(other.text, forbidden);
        }

        expect(await snapshot(t.orgA.id)).toBe(before);
        expect(await snapshot(t.orgB.id)).toBe(beforeB);
        expect(sent).toEqual([]);
      });

      it(`${kind} token of A limited to A1 sees nothing of A2 or of the whole organization`, async () => {
        const t = await seedTenants();
        const { headers } = await tokenOf(kind, t.orgA, [t.A1.id]);
        const before = await snapshot(t.orgA.id);
        const forbidden = [...t.A2.markers, ...t.B1.markers, ...t.orgA.orgWideMarkers, ...t.orgB.orgWideMarkers];

        for (const [name, extra, own] of READS) {
          for (const where of [{}, { organizationId: t.orgA.id }]) {
            const r = await call(headers, name, { ...where, ...extra });
            expect(r.isError, `${name}: ${r.text.slice(0, 200)}`).toBe(false);
            expect(r.text, name).toContain(own(t.A1));
            expectNoMarkers(r.text, forbidden);
          }
        }
        for (const [name, extra] of [...BY_PROJECT, ['get_entity', { type: 'ip', value: t.A2.entityIp }]] as const) {
          const hidden = await call(headers, name, { ...extra, projectId: t.A2.id });
          expect(hidden.isError, name).toBe(true);
          expect(hidden.text, name).toBe((await call(headers, name, { ...extra, projectId: randomUUID() })).text);
        }
        const attacks: Array<[string, (id: string) => Record<string, unknown>, string[]]> = [
          ['get_detector', (id) => ({ detectorId: id }), [t.A2.detectorId, t.orgA.orgWideDetectorId]],
          [
            'answer_detector_question',
            (id) => ({ detectorId: id, address: t.A2.questionIp, answer: 'office' }),
            [t.A2.detectorId, t.orgA.orgWideDetectorId],
          ],
          ['list_exceptions', (id) => ({ ruleId: id }), [t.A2.projectRuleId, t.orgA.sigmaRuleId]],
          ['create_exception', (id) => exceptionFor(t.A1, id), [t.A2.projectRuleId, t.orgA.sigmaRuleId, t.orgA.orgWideDetectorId]],
          ['create_error_issue', (id) => ({ groupId: id }), [t.A2.errorGroupId, t.A2.linkedGroupId]],
        ];
        for (const [name, args, targets] of attacks) {
          const unknown = await call(headers, name, args(randomUUID()));
          expect(unknown.isError, name).toBe(true);
          for (const id of targets) expect(await call(headers, name, args(id)), name).toEqual(unknown);
        }
        expect(await snapshot(t.orgA.id)).toBe(before);
        expect(sent).toEqual([]);
      });
    }

    it('a confirm code shown to the owner of A is worth nothing to anybody else, and stays good for them', async () => {
      const t = await seedTenants();
      const owner = await tokenOf('personal', t.orgA);
      const exceptionArgs = { organizationId: t.orgA.id, ...exceptionFor(t.A1, t.A1.projectRuleId) };
      const shownException = await call(owner.headers, 'create_exception', exceptionArgs);
      const shownIssue = await call(owner.headers, 'create_error_issue', { groupId: t.A1.errorGroupId });
      expect(shownException.data).toMatchObject({ created: false, confirm: expect.any(String) });
      expect(shownIssue.data).toMatchObject({ created: false, confirm: expect.any(String) });
      const { title, body } = shownIssue.data.draft;
      const confirmed = {
        create_exception: { ...exceptionArgs, confirm: shownException.data.confirm },
        create_error_issue: { groupId: t.A1.errorGroupId, title, body, confirm: shownIssue.data.confirm },
      };
      const before = await snapshot(t.orgA.id);
      const beforeB = await snapshot(t.orgB.id);

      const admin = await createTestUser({ email: `admin-${randomUUID()}@example.com` });
      await db.insertInto('organization_members').values({ user_id: admin.id, organization_id: t.orgA.id, role: 'admin' }).execute();
      const outside = {
        'personal token of B': await tokenOf('personal', t.orgB),
        'organization token of B': await tokenOf('organization', t.orgB),
        'organization token of A': await tokenOf('organization', t.orgA),
        'the owner, read only': await personalToken(t.orgA.ownerId, { scopes: EVERY_SCOPE }),
        'the owner, limited to A2': await tokenOf('personal', t.orgA, [t.A2.id]),
      };
      for (const [who, { headers }] of Object.entries(outside)) {
        for (const [name, args] of Object.entries(confirmed)) {
          const r = await call(headers, name, args);
          expect(r.isError, `${name} by ${who}`).toBe(true);
          expectNoMarkers(r.text, t.A1.markers);
        }
      }
      // On what is theirs, and by another admin of A, the code is not good: they get a draft of their own.
      const foreign = outside['personal token of B'].headers;
      const second = (await personalToken(admin.id, everything)).headers;
      const drafts = [
        await call(foreign, 'create_exception', {
          ...confirmed.create_exception, organizationId: t.orgB.id, ruleId: t.B1.projectRuleId,
        }),
        await call(foreign, 'create_error_issue', { ...confirmed.create_error_issue, groupId: t.B1.errorGroupId }),
        await call(second, 'create_exception', confirmed.create_exception),
        await call(second, 'create_error_issue', confirmed.create_error_issue),
      ];
      for (const r of drafts) {
        expect(r.data, r.text).toMatchObject({ created: false, reason: expect.any(String), confirm: expect.any(String) });
        expect([shownException.data.confirm, shownIssue.data.confirm]).not.toContain(r.data.confirm);
      }
      expect(issuesCreated()).toEqual([]);
      expect(await snapshot(t.orgA.id)).toBe(before);
      const rowsOfB = (text: string) => ({ ...JSON.parse(text), codes: null });
      expect(rowsOfB(await snapshot(t.orgB.id))).toEqual(rowsOfB(beforeB));

      // Control: the codes were real, and nobody used them up.
      for (const [name, args] of Object.entries(confirmed)) {
        const r = await call(owner.headers, name, args);
        expect(r.data, `${name}: ${r.text.slice(0, 200)}`).toMatchObject({ created: true });
      }
      expect(issuesCreated()).toHaveLength(1);
    });
  });

  describe('item ids: a real id out of reach answers exactly like an unknown id', () => {
    interface IdCase {
      tool: string;
      /** Arguments for the item behind `ids`, aimed through a project the credential reaches. */
      args: (ids: ItemIds, reach: ProjectSeed, org: OrgSeed) => Record<string, unknown>;
    }
    interface ItemIds {
      errorGroupId: string;
      incidentId: string;
      sigmaRuleId: string;
      monitorId: string;
      statusIncidentId: string;
      maintenanceId: string;
      hostId: string;
      dashboardId: string;
      ruleId: string;
      detectorId: string;
      questionIp: string;
      projectRuleId: string;
      linkedGroupId: string;
    }
    const idsOf = (p: ProjectSeed, sigmaRuleId: string): ItemIds => ({
      errorGroupId: p.errorGroupId,
      incidentId: p.incidentId,
      sigmaRuleId,
      monitorId: p.monitorId,
      statusIncidentId: p.statusIncidentId,
      maintenanceId: p.maintenanceId,
      hostId: p.hostId,
      dashboardId: p.dashboardId,
      ruleId: p.ruleId,
      detectorId: p.detectorId,
      questionIp: p.questionIp,
      projectRuleId: p.projectRuleId,
      linkedGroupId: p.linkedGroupId,
    });
    const panelConfig = (projectId: string) => ({
      type: 'log_table', title: 'ZZPANEL', source: 'logs', projectId, mode: 'snapshot', timeRange: '24h',
      levels: [], service: null, maxRows: 20, columns: [], builtinColumns: ['time', 'message'], wrapCells: false,
    });
    const CASES: IdCase[] = [
      { tool: 'get_error_group', args: (i) => ({ groupId: i.errorGroupId }) },
      { tool: 'get_error_group_logs', args: (i) => ({ groupId: i.errorGroupId }) },
      { tool: 'update_error_group', args: (i) => ({ groupId: i.errorGroupId, action: 'resolve' }) },
      { tool: 'get_incident', args: (i) => ({ incidentId: i.incidentId }) },
      { tool: 'update_incident', args: (i) => ({ incidentId: i.incidentId, severity: 'critical' }) },
      { tool: 'acknowledge_incident', args: (i) => ({ incidentId: i.incidentId }) },
      { tool: 'add_incident_comment', args: (i) => ({ incidentId: i.incidentId, comment: 'ZZCOMMENT' }) },
      { tool: 'get_sigma_rule', args: (i, _p, o) => ({ ruleId: i.sigmaRuleId, organizationId: o.id }) },
      { tool: 'set_sigma_rule_enabled', args: (i, _p, o) => ({ ruleId: i.sigmaRuleId, organizationId: o.id, enabled: false }) },
      { tool: 'set_sigma_rule_state', args: (i, _p, o) => ({ ruleId: i.sigmaRuleId, organizationId: o.id, state: 'test' }) },
      { tool: 'get_monitor', args: (i, p) => ({ projectId: p.id, monitorId: i.monitorId }) },
      { tool: 'set_monitor_enabled', args: (i, p) => ({ projectId: p.id, monitorId: i.monitorId, enabled: false }) },
      { tool: 'get_status_incident', args: (i, p) => ({ projectId: p.id, incidentId: i.statusIncidentId }) },
      { tool: 'update_maintenance', args: (i, p) => ({ projectId: p.id, maintenanceId: i.maintenanceId, title: 'ZZRENAMED' }) },
      { tool: 'get_hardware_host', args: (i, p) => ({ projectId: p.id, hostId: i.hostId }) },
      { tool: 'get_dashboard', args: (i) => ({ dashboardId: i.dashboardId }) },
      { tool: 'add_dashboard_panel', args: (i, p) => ({ dashboardId: i.dashboardId, config: panelConfig(p.id) }) },
      { tool: 'update_alert_rule', args: (i) => ({ ruleId: i.ruleId, name: 'ZZRENAMED' }) },
      { tool: 'snooze_alert_rule', args: (i) => ({ ruleId: i.ruleId, until: inAnHour() }) },
      { tool: 'get_error_group', args: (i) => ({ groupId: i.linkedGroupId }) },
      { tool: 'create_error_issue', args: (i) => ({ groupId: i.errorGroupId }) },
      {
        tool: 'link_error_issue',
        args: (i, p) => ({ groupId: i.errorGroupId, url: `https://github.com/${p.repo}/issues/3` }),
      },
      { tool: 'get_detector', args: (i, _p, o) => ({ detectorId: i.detectorId, organizationId: o.id }) },
      {
        tool: 'answer_detector_question',
        args: (i, _p, o) => ({ detectorId: i.detectorId, organizationId: o.id, address: i.questionIp, answer: 'office' }),
      },
      { tool: 'list_exceptions', args: (i, _p, o) => ({ ruleId: i.projectRuleId, organizationId: o.id }) },
      { tool: 'create_exception', args: (i, p, o) => ({ ...exceptionFor(p, i.projectRuleId), organizationId: o.id }) },
      { tool: 'create_exception', args: (i, p, o) => ({ ...exceptionFor(p, i.detectorId), organizationId: o.id }) },
    ];

    it('another organization, an unreachable project of the same organization and a random uuid read the same', async () => {
      const t = await seedTenants();
      // The owner of A, limited to A1: A2 is an unreachable project of the same organization.
      const { headers } = await personalToken(t.orgA.ownerId, {
        allProjects: false,
        projectIds: [t.A1.id],
        scopes: EVERY_SCOPE,
        writeScopes: WRITABLE_SCOPES,
      });
      const own = idsOf(t.A1, t.orgA.sigmaRuleId);
      const foreign = idsOf(t.B1, t.orgB.sigmaRuleId);
      const sameOrg = idsOf(t.A2, t.orgA.sigmaRuleId);
      const random = (): ItemIds => ({
        errorGroupId: randomUUID(), incidentId: randomUUID(), sigmaRuleId: randomUUID(), monitorId: randomUUID(),
        statusIncidentId: randomUUID(), maintenanceId: randomUUID(), hostId: randomUUID(), dashboardId: randomUUID(),
        ruleId: randomUUID(), detectorId: randomUUID(), questionIp: '203.0.113.250', projectRuleId: randomUUID(),
        linkedGroupId: randomUUID(),
      });
      const before = await snapshot(t.orgA.id);
      const beforeB = await snapshot(t.orgB.id);

      for (const c of CASES) {
        const aim = (ids: ItemIds) => c.args(ids, t.A1, t.orgA);
        const unknown = await call(headers, c.tool, aim(random()));
        expect(unknown.isError, `${c.tool} unknown id`).toBe(true);
        const other = await call(headers, c.tool, aim(foreign));
        expect(other.isError, `${c.tool} id of another organization`).toBe(true);
        expect(other.text, `${c.tool} id of another organization`).toBe(unknown.text);
        // For Sigma rules the same-organization id is hidden by partial reach (they are organization wide).
        const hidden = await call(headers, c.tool, aim(sameOrg));
        expect(hidden.isError, `${c.tool} id of an unreachable project`).toBe(true);
        expect(hidden.text, `${c.tool} id of an unreachable project`).toBe(unknown.text);
      }
      expect(await snapshot(t.orgA.id)).toBe(before);
      expect(await snapshot(t.orgB.id)).toBe(beforeB);

      // Control: the same calls with the id of the reachable project work, so the failures above are about the id.
      const full = await personalToken(t.orgA.ownerId, { scopes: EVERY_SCOPE, writeScopes: WRITABLE_SCOPES });
      for (const c of CASES) {
        const r = await call(c.tool.includes('sigma') ? full.headers : headers, c.tool, c.args(own, t.A1, t.orgA));
        expect(r.isError, `${c.tool} control: ${r.text.slice(0, 200)}`).toBe(false);
      }
    });

    it('an organization-wide alert rule of the organization reads like an unknown id without full reach', async () => {
      const t = await seedTenants();
      const { headers } = await personalToken(t.orgA.ownerId, {
        allProjects: false,
        projectIds: [t.A1.id],
        scopes: EVERY_SCOPE,
        writeScopes: WRITABLE_SCOPES,
      });
      for (const [tool, extra] of [
        ['update_alert_rule', { name: 'ZZRENAMED' }],
        ['snooze_alert_rule', { until: inAnHour() }],
      ] as const) {
        const unknown = await call(headers, tool, { ruleId: randomUUID(), ...extra });
        const wide = await call(headers, tool, { ruleId: t.orgA.orgWideRuleId, ...extra });
        expect(wide.isError, tool).toBe(true);
        expect(wide.text, tool).toBe(unknown.text);
      }
    });
  });

  describe('span alert rules', () => {
    const spanRuleOf = (organizationId: string, projectId: string, key: string) =>
      alertsService.createAlertRule({
        organizationId,
        projectId,
        name: `ZZSPANRULE${key}`,
        level: [],
        threshold: 0,
        timeWindow: 5,
        emailRecipients: [],
        alertType: 'span',
        spanConfig: {
          measure: 'p95Ms',
          filters: { operation: `ZZSPANOP${key}`, attr: `zz.attr:ZZSPANATTR${key}` },
          groupBy: [],
          condition: 'above',
          threshold: 500,
          window: '5m',
          forEvaluations: 2,
          severity: 'high',
          minSpans: 10,
        },
      });

    it('MR05 a foreign span rule, one of an unreachable project and a random id read the same', async () => {
      const t = await seedTenants();
      const own = await spanRuleOf(t.orgA.id, t.A1.id, 'OWN');
      const sameOrg = await spanRuleOf(t.orgA.id, t.A2.id, 'SAMEORG');
      const foreign = await spanRuleOf(t.orgB.id, t.B1.id, 'FOREIGN');
      const { headers } = await personalToken(t.orgA.ownerId, {
        allProjects: false,
        projectIds: [t.A1.id],
        scopes: EVERY_SCOPE,
        writeScopes: WRITABLE_SCOPES,
      });
      const before = await snapshot(t.orgA.id);
      const beforeB = await snapshot(t.orgB.id);

      for (const [tool, extra] of [
        ['update_alert_rule', { name: 'ZZRENAMED' }],
        ['update_alert_rule', { enabled: false }],
        ['snooze_alert_rule', { until: inAnHour() }],
      ] as const) {
        const unknown = await call(headers, tool, { ruleId: randomUUID(), ...extra });
        expect(unknown.isError, tool).toBe(true);
        for (const id of [foreign.id, sameOrg.id]) {
          const r = await call(headers, tool, { ruleId: id, ...extra });
          expect(r.isError, tool).toBe(true);
          expect(r.text, tool).toBe(unknown.text);
        }
      }
      expect(await snapshot(t.orgA.id)).toBe(before);
      expect(await snapshot(t.orgB.id)).toBe(beforeB);

      // Reads: only the reachable span rule is listed, and no filter value of any of them is shown.
      const rules = await call(headers, 'list_alert_rules');
      expect(rules.isError).toBe(false);
      const ids = (rules.data.rules as { id: string }[]).map((r) => r.id);
      expect(ids).toContain(own.id);
      expect(ids).not.toContain(sameOrg.id);
      expect(ids).not.toContain(foreign.id);
      expect(rules.text).not.toMatch(/ZZSPANOP|ZZSPANATTR|ZZSPANRULESAMEORG|ZZSPANRULEFOREIGN/);

      await db.insertInto('alert_history').values({ rule_id: foreign.id, triggered_at: new Date(), log_count: 0 }).execute();
      await db.insertInto('alert_history').values({ rule_id: sameOrg.id, triggered_at: new Date(), log_count: 0 }).execute();
      const history = await call(headers, 'get_alert_history', { limit: 100 });
      expect(history.isError).toBe(false);
      expect(history.text).not.toContain(foreign.id);
      expect(history.text).not.toContain(sameOrg.id);

      // Control: the reachable rule is writable, so the failures above are about the id.
      const ok = await call(headers, 'update_alert_rule', { ruleId: own.id, name: 'ZZRENAMED' });
      expect(ok.isError, ok.text).toBe(false);
    });

    it('a span rule cannot be created in a project the token does not reach, or without a project', async () => {
      const t = await seedTenants();
      const { headers } = await personalToken(t.orgA.ownerId, {
        allProjects: false,
        projectIds: [t.A1.id],
        scopes: EVERY_SCOPE,
        writeScopes: WRITABLE_SCOPES,
      });
      const before = await snapshot(t.orgA.id);
      const config = { measure: 'count', condition: 'below', threshold: 1, window: '5m', forEvaluations: 1 };
      for (const projectId of [t.A2.id, t.B1.id, randomUUID(), undefined]) {
        const r = await call(headers, 'create_alert_rule', {
          name: 'ZZSPAN',
          alertType: 'span',
          spanConfig: config,
          ...(projectId ? { projectId } : {}),
        });
        expect(r.isError, String(projectId)).toBe(true);
      }
      expect(await snapshot(t.orgA.id)).toBe(before);
    });
  });

  describe('a read-only token, on every write tool', () => {
    for (const kind of ['organization', 'personal'] as const) {
      it(`${kind} token with every data kind and no write grant lists no write tool and is refused by name`, async () => {
        const t = await seedTenants();
        const { headers } =
          kind === 'organization'
            ? await orgToken(t.orgA.id, t.orgA.ownerId, { allProjects: true, scopes: EVERY_SCOPE })
            : await personalToken(t.orgA.ownerId, { scopes: EVERY_SCOPE });
        const listed = await listTools(headers);
        expect(listed.filter((x) => x.annotations?.readOnlyHint !== true).map((x) => x.name)).toEqual([]);

        const before = await snapshot(t.orgA.id);
        const target: Target = { p: t.A1, org: t.orgA };
        for (const name of writeTools) {
          const r = await call(headers, name, TOOLS[name].args(target));
          expect(r.isError, `${name} must fail for a read-only token`).toBe(true);
        }
        expect(await snapshot(t.orgA.id)).toBe(before);
      });
    }

    it('the arguments of the table are valid: a full personal token succeeds on every write tool', async () => {
      const t = await seedTenants();
      const { headers } = await personalToken(t.orgA.ownerId, { scopes: EVERY_SCOPE, writeScopes: WRITABLE_SCOPES });
      const target: Target = { p: t.A1, org: t.orgA };
      for (const name of writeTools) {
        const r = await call(headers, name, TOOLS[name].args(target));
        expect(r.isError, `${name} control: ${r.text.slice(0, 300)}`).toBe(false);
      }
    });
  });

  describe('a full project API key, on every tool', () => {
    it('lists exactly the tools of logs, traces, alerts and metrics, and no write tool', async () => {
      const t = await seedTenants();
      const tools = await listTools({ 'x-api-key': t.A1.apiKey });
      const expected = Object.entries(TOOLS)
        .filter(([, s]) => !s.write && (s.scope === 'always' || API_KEY_KINDS.includes(s.scope)))
        .map(([n]) => n)
        .sort();
      expect(tools.map((x) => x.name).sort()).toEqual(expected);
      for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    });

    it('is refused by name on every write tool and on every tool of another data kind', async () => {
      const t = await seedTenants();
      const headers = { 'x-api-key': t.A1.apiKey };
      const before = await snapshot(t.orgA.id);
      const target: Target = { p: t.A1, org: t.orgA };
      const refused = Object.entries(TOOLS).filter(
        ([, s]) => s.write || s.scope === 'any-write' || (s.scope !== 'always' && !API_KEY_KINDS.includes(s.scope)),
      );
      expect(refused.length).toBeGreaterThan(writeTools.length);
      for (const [name, spec] of refused) {
        const r = await call(headers, name, spec.args(target));
        expect(r.isError, `${name} must be refused to an API key`).toBe(true);
        expectNoMarkers(r.text, [...t.A1.markers.filter((m) => m !== t.A1.id), ...t.orgA.orgWideMarkers]);
      }
      expect(await snapshot(t.orgA.id)).toBe(before);
    });
  });

  describe('secrets', () => {
    it('no read tool of a full-power token shows a webhook, routing key, monitor credential or member email', async () => {
      const t = await seedTenants();
      const { headers } = await personalToken(t.orgA.ownerId, { scopes: EVERY_SCOPE, writeScopes: WRITABLE_SCOPES });
      const target: Target = { p: t.A1, org: t.orgA };
      const texts: string[] = [];
      for (const [name, spec] of Object.entries(TOOLS)) {
        if (spec.write) continue;
        const r = await call(headers, name, spec.args(target));
        texts.push(r.text);
        // Control: the tools do answer here, so an empty answer cannot pass for "no secrets".
        expect(r.isError, `${name}: ${r.text.slice(0, 300)}`).toBe(false);
      }
      const joined = texts.join('\n');
      for (const secret of SECRETS) expect(joined, `leaked ${secret}`).not.toContain(secret);
      // The seeded items really came back (names, not their secrets).
      for (const shown of [
        `ZZMON${t.A1.key}`, `ZZCHANAHOOK`, `ZZCHANAPD`, `ZZMemberNameA`, `ZZSIGMAA`, `ZZERR${t.A1.key}`,
        `ZZINC${t.A1.key}`, `ZZDASH${t.A1.key}`, `ZZSTATUS${t.A1.key}`, `ZZMAINT${t.A1.key}`, `ZZHOST${t.A1.key}`,
        `ZZPRULE${t.A1.key}`, `ZZDET${t.A1.key}`, `ZZEXC${t.A1.key}`, t.A1.questionIp, t.A1.entityIp,
        `https://github.com/${t.A1.repo}/issues/1`,
      ]) {
        expect(joined, `${shown} should be listed`).toContain(shown);
      }
      expect(joined).toContain(`zzmonhost${t.A1.key}.example.org`.toLowerCase());
    });
  });
});
