import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { capabilities } from '../../../capabilities/facade.js';
import { truncateAllTables, createTestContext, createTestProject, createTestSigmaRule, createTestUser } from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const PACK_ID = 'startup-reliability';

describe('MCP security write tools', () => {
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

  async function raw(headers: Record<string, string>, method: string, params?: unknown) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...headers },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  async function call(headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) {
    const body = await raw(headers, 'tools/call', { name, arguments: args });
    if (body.error) return { isError: true, text: String(body.error.message), data: null };
    const text: string = body.result.content[0].text;
    const isError = body.result.isError === true;
    return { isError, text, data: isError ? null : JSON.parse(text) };
  }

  type Ctx = Awaited<ReturnType<typeof createTestContext>>;

  async function orgToken(
    ctx: Ctx,
    over: { writeScopes?: 'security'[]; allProjects?: boolean; projectIds?: string[] } = {},
  ) {
    const { token } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: ['security'],
      writeScopes: over.writeScopes ?? ['security'],
      allProjects: over.allProjects ?? true,
      projectIds: over.projectIds ?? [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  async function userToken(userId: string) {
    const { token } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId,
      createdBy: userId,
      name: 'p',
      scopes: ['security'],
      writeScopes: ['security'],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${token}` };
  }

  async function addIncident(ctx: Ctx, over: Record<string, unknown> = {}) {
    const row = await db
      .insertInto('incidents')
      .values({
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        title: 'Inc',
        severity: 'high',
        source: 'sigma',
        description: 'secret description',
        ...over,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function incident(id: string) {
    return db.selectFrom('incidents').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  }

  async function audit(organizationId: string, action: string) {
    return db
      .selectFrom('audit_log')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('action', '=', action as never)
      .execute();
  }

  async function auditCount(organizationId: string) {
    const rows = await db.selectFrom('audit_log').select('id').where('organization_id', '=', organizationId).execute();
    return rows.length;
  }

  async function setLimit(organizationId: string, capability: string, limit: number) {
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: organizationId, capability, enabled: null, limit_value: limit } as never)
      .execute();
    capabilities.invalidate(organizationId);
  }

  async function crossProjectIncident(ctx: Ctx) {
    const p2 = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const rule = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: p2.id });
    const id = await addIncident(ctx);
    await db
      .insertInto('detection_events')
      .values({
        time: new Date(),
        organization_id: ctx.organization.id,
        project_id: p2.id,
        sigma_rule_id: rule.id,
        log_id: '00000000-0000-4000-8000-000000000001',
        severity: 'high',
        rule_title: 'Rule',
        service: 'svc',
        log_level: 'error',
        log_message: 'x',
        incident_id: id,
      } as never)
      .execute();
    return { id, p2 };
  }

  it('offers the tools only with write on security, with write annotations; never to an API key', async () => {
    const ctx = await createTestContext();
    const names = ['update_incident', 'acknowledge_incident', 'add_incident_comment', 'set_sigma_rule_enabled', 'set_sigma_rule_state', 'enable_detection_pack'];
    const listed = await raw(await orgToken(ctx), 'tools/list');
    const tools = (listed.result.tools as { name: string; annotations: Record<string, boolean> }[]).filter((t) => names.includes(t.name));
    expect(tools.map((t) => t.name).sort()).toEqual([...names].sort());
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });

    for (const h of [await orgToken(ctx, { writeScopes: [] }), { 'x-api-key': ctx.apiKey.plainKey }]) {
      const l = await raw(h, 'tools/list');
      const got = (l.result.tools as { name: string }[]).map((t) => t.name);
      for (const n of names) expect(got).not.toContain(n);
    }
  });

  describe('update_incident', () => {
    it('updates status, severity and assignee with an audit row; the view has no emails', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const h = await orgToken(ctx);
      const res = await call(h, 'update_incident', { incidentId: id, status: 'resolved', severity: 'low', assigneeId: ctx.user.id });
      expect(res.isError).toBe(false);
      expect(res.data.incident).toMatchObject({ id, status: 'resolved', severity: 'low', assigneeName: ctx.user.name });
      expect(res.text).not.toContain(ctx.user.email);
      const row = await incident(id);
      expect(row.status).toBe('resolved');
      expect(row.resolved_by).toBeNull(); // organization token has no user
      const rows = await audit(ctx.organization.id, 'incident.status_changed');
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata).toMatchObject({ via: 'mcp', updatedFields: ['status', 'severity', 'assigneeId'] });
    });

    it('a personal token stamps the user on the incident', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const res = await call(await userToken(ctx.user.id), 'update_incident', { incidentId: id, status: 'resolved' });
      expect(res.isError).toBe(false);
      expect((await incident(id)).resolved_by).toBe(ctx.user.id);
    });

    it('uses incident.updated when no status is sent, and edits title and description', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const res = await call(await orgToken(ctx), 'update_incident', { incidentId: id, title: 'New title', description: 'new desc' });
      expect(res.isError).toBe(false);
      expect(res.data.incident).toMatchObject({ title: 'New title', description: 'new desc' });
      expect(await audit(ctx.organization.id, 'incident.updated')).toHaveLength(1);
    });

    it('returns the service message for an invalid transition and writes nothing', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx, { source: 'manual' });
      const res = await call(await orgToken(ctx), 'update_incident', { incidentId: id, status: 'false_positive' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('False positive applies to security incidents only');
      expect((await incident(id)).status).toBe('open');
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('a member marks a false positive, which silences the attacker, and cannot reopen over a newer incident', async () => {
      const ctx = await createTestContext();
      const member = await createTestUser({ email: `member-${randomUUID()}@example.com` });
      await db.insertInto('organization_members').values({ organization_id: ctx.organization.id, user_id: member.id, role: 'member' }).execute();
      const h = await userToken(member.id);
      const id = await addIncident(ctx);
      const key = { organization_id: ctx.organization.id, project_id: ctx.project.id, grouping_key: 'ip:81.2.69.160' };
      await db.insertInto('incident_grouping_keys').values({ ...key, incident_id: id }).execute();
      expect((await call(h, 'update_incident', { incidentId: id, status: 'false_positive' })).isError).toBe(false);
      const keys = () => db.selectFrom('incident_grouping_keys').selectAll().where('organization_id', '=', ctx.organization.id).execute();
      expect((await keys())[0].muted_until!.getTime()).toBeGreaterThan(Date.now());

      const newer = await addIncident(ctx, { title: 'Newer' });
      await db.updateTable('incident_grouping_keys').set({ released_at: new Date() }).where('organization_id', '=', ctx.organization.id).execute();
      await db.insertInto('incident_grouping_keys').values({ ...key, incident_id: newer }).execute();
      const res = await call(h, 'update_incident', { incidentId: id, status: 'open' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('Merge the two');
      expect((await incident(id)).status).toBe('false_positive');
    });

    it('refuses an assignee from another organization with a clear message', async () => {
      const ctx = await createTestContext();
      const outsider = await createTestUser({ email: `outsider-${randomUUID()}@example.com` });
      const id = await addIncident(ctx);
      const res = await call(await orgToken(ctx), 'update_incident', { incidentId: id, assigneeId: outsider.id });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('not a member');
      expect((await incident(id)).assignee_id).toBeNull();
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('rejects an empty update and unknown keys', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const h = await orgToken(ctx);
      expect((await call(h, 'update_incident', { incidentId: id })).isError).toBe(true);
      expect((await call(h, 'update_incident', { incidentId: id, status: 'open', foo: 1 })).isError).toBe(true);
    });

    it('does not reach another organization, an unreachable project or a project-less incident for partial reach', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      const hiddenProject = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const foreign = await addIncident(other, { project_id: other.project.id });
      const hidden = await addIncident(ctx, { project_id: hiddenProject.id });
      const wide = await addIncident(ctx, { project_id: null, source: 'manual' });
      const h = await orgToken(ctx, { allProjects: false, projectIds: [ctx.project.id] });
      for (const id of [foreign, hidden, wide]) {
        const res = await call(h, 'update_incident', { incidentId: id, status: 'resolved' });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('not found or not accessible');
        expect((await incident(id)).status).toBe('open');
      }
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('cross-project incident, partial reach: status works with a redacted view, title and description are refused', async () => {
      const ctx = await createTestContext();
      const { id } = await crossProjectIncident(ctx);
      const h = await orgToken(ctx, { allProjects: false, projectIds: [ctx.project.id] });

      const refused = await call(h, 'update_incident', { incidentId: id, title: 'hijack' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('every project of the organization');
      const refusedDesc = await call(h, 'update_incident', { incidentId: id, description: 'x' });
      expect(refusedDesc.isError).toBe(true);
      expect((await incident(id)).title).toBe('Inc');

      const ok = await call(h, 'update_incident', { incidentId: id, status: 'investigating' });
      expect(ok.isError).toBe(false);
      expect(ok.data.incident.crossProject).toBe(true);
      expect(ok.data.incident.description).toBeNull();
      expect(ok.data.incident.lastEventAt).toBeNull();
      expect(ok.data.incident).not.toHaveProperty('detectionCount');
      expect(ok.text).not.toContain('secret description');
      expect((await incident(id)).status).toBe('investigating');
    });

    it('cross-project incident with full reach: title edit works and the view is not redacted', async () => {
      const ctx = await createTestContext();
      const { id } = await crossProjectIncident(ctx);
      const res = await call(await orgToken(ctx), 'update_incident', { incidentId: id, title: 'Renamed' });
      expect(res.isError).toBe(false);
      expect(res.data.incident).toMatchObject({ title: 'Renamed', crossProject: false, description: 'secret description' });
    });

    it('read-only token cannot write', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const res = await call(await orgToken(ctx, { writeScopes: [] }), 'update_incident', { incidentId: id, status: 'resolved' });
      expect(res.isError).toBe(true);
      expect((await incident(id)).status).toBe('open');
    });
  });

  describe('acknowledge_incident', () => {
    it('acknowledges with a personal token, stamping the user, and audits', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const res = await call(await userToken(ctx.user.id), 'acknowledge_incident', { incidentId: id });
      expect(res.isError).toBe(false);
      expect(res.data.incident.status).toBe('investigating');
      const row = await incident(id);
      expect(row.acknowledged_by).toBe(ctx.user.id);
      const rows = await audit(ctx.organization.id, 'incident.status_changed');
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata).toMatchObject({ via: 'mcp', acknowledged: true });
    });

    it('a repeated acknowledge changes nothing and writes no second audit row', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const h = await userToken(ctx.user.id);
      expect((await call(h, 'acknowledge_incident', { incidentId: id })).isError).toBe(false);
      const again = await call(h, 'acknowledge_incident', { incidentId: id });
      expect(again.isError).toBe(false);
      expect(again.data.incident.status).toBe('investigating');
      expect(await audit(ctx.organization.id, 'incident.status_changed')).toHaveLength(1);
    });

    it('an organization token gets the personal-token message and nothing is written', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const res = await call(await orgToken(ctx), 'acknowledge_incident', { incidentId: id });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('personal access tokens only');
      expect((await incident(id)).status).toBe('open');
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('returns the service message for a resolved incident', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx, { status: 'resolved' });
      const res = await call(await userToken(ctx.user.id), 'acknowledge_incident', { incidentId: id });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('Only open incidents can be acknowledged');
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('does not reach an unreachable incident', async () => {
      const ctx = await createTestContext();
      const hiddenProject = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const id = await addIncident(ctx, { project_id: hiddenProject.id });
      const { token } = await accessTokensService.create({
        ownerType: 'user',
        organizationId: null,
        userId: ctx.user.id,
        createdBy: ctx.user.id,
        name: 'p',
        scopes: ['security'],
        writeScopes: ['security'],
        allProjects: false,
        projectIds: [ctx.project.id],
        expiresAt: null,
      });
      const res = await call({ authorization: `Bearer ${token}` }, 'acknowledge_incident', { incidentId: id });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('not found or not accessible');
      expect((await incident(id)).status).toBe('open');
    });
  });

  describe('add_incident_comment', () => {
    it('adds a comment under the personal token owner, audits it and returns no email', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const res = await call(await userToken(ctx.user.id), 'add_incident_comment', { incidentId: id, comment: 'looking into it' });
      expect(res.isError).toBe(false);
      expect(res.data.comment).toMatchObject({ comment: 'looking into it', authorName: ctx.user.name });
      expect(res.text).not.toContain(ctx.user.email);
      const rows = await db.selectFrom('incident_comments').selectAll().where('incident_id', '=', id).execute();
      expect(rows).toHaveLength(1);
      expect(rows[0].user_id).toBe(ctx.user.id);
      const logged = await audit(ctx.organization.id, 'incident.commented');
      expect(logged).toHaveLength(1);
      expect(logged[0].metadata).toMatchObject({ via: 'mcp', commentId: rows[0].id });
    });

    it('an organization token gets the personal-token message (user_id is NOT NULL)', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const res = await call(await orgToken(ctx), 'add_incident_comment', { incidentId: id, comment: 'hi' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('personal access tokens only');
      const rows = await db.selectFrom('incident_comments').select('id').execute();
      expect(rows).toHaveLength(0);
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('enforces 1 to 5000 characters', async () => {
      const ctx = await createTestContext();
      const id = await addIncident(ctx);
      const h = await userToken(ctx.user.id);
      expect((await call(h, 'add_incident_comment', { incidentId: id, comment: '' })).isError).toBe(true);
      expect((await call(h, 'add_incident_comment', { incidentId: id, comment: 'x'.repeat(5001) })).isError).toBe(true);
      expect((await call(h, 'add_incident_comment', { incidentId: id, comment: 'x'.repeat(5000) })).isError).toBe(false);
    });

    it('comments on a cross-project incident under partial reach without exposing aggregates', async () => {
      const ctx = await createTestContext();
      const { id } = await crossProjectIncident(ctx);
      const { token } = await accessTokensService.create({
        ownerType: 'user',
        organizationId: null,
        userId: ctx.user.id,
        createdBy: ctx.user.id,
        name: 'p',
        scopes: ['security'],
        writeScopes: ['security'],
        allProjects: false,
        projectIds: [ctx.project.id],
        expiresAt: null,
      });
      const res = await call({ authorization: `Bearer ${token}` }, 'add_incident_comment', { incidentId: id, comment: 'ok' });
      expect(res.isError).toBe(false);
      expect(res.text).not.toContain('secret description');
    });
  });

  async function roleUser(ctx: Ctx, role: 'member' | 'admin') {
    const user = await createTestUser({ email: `${role}-${randomUUID()}@example.com` });
    await db
      .insertInto('organization_members')
      .values({ organization_id: ctx.organization.id, user_id: user.id, role })
      .execute();
    return user;
  }

  describe('set_sigma_rule_enabled', () => {
    it('refuses a member personal token and lets an admin toggle', async () => {
      const ctx = await createTestContext();
      const rule = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      const member = await roleUser(ctx, 'member');
      const refused = await call(await userToken(member.id), 'set_sigma_rule_enabled', { ruleId: rule.id, enabled: false });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('owner or admin');
      const row = await db.selectFrom('sigma_rules').select('enabled').where('id', '=', rule.id).executeTakeFirstOrThrow();
      expect(row.enabled).toBe(true);

      const admin = await roleUser(ctx, 'admin');
      const ok = await call(await userToken(admin.id), 'set_sigma_rule_enabled', { ruleId: rule.id, enabled: false });
      expect(ok.isError).toBe(false);
      expect(ok.data.rule.enabled).toBe(false);
    });

    it('enables and disables a rule with rule.enabled / rule.disabled audit rows; no webhook or recipients', async () => {
      const ctx = await createTestContext();
      const rule = await createTestSigmaRule({
        organizationId: ctx.organization.id,
        projectId: ctx.project.id,
        webhookUrl: 'https://example.com/secret-hook',
        emailRecipients: ['secret-recipient@example.com'],
      });
      await db.updateTable('sigma_rules').set({ enabled: false }).where('id', '=', rule.id).execute();
      const h = await orgToken(ctx);
      const on = await call(h, 'set_sigma_rule_enabled', { ruleId: rule.id, enabled: true });
      expect(on.isError).toBe(false);
      expect(on.data.rule).toMatchObject({ id: rule.id, enabled: true });
      expect(on.text).not.toContain('secret-hook');
      expect(on.text).not.toContain('secret-recipient');
      const off = await call(h, 'set_sigma_rule_enabled', { ruleId: rule.id, enabled: false });
      expect(off.data.rule.enabled).toBe(false);
      expect(await audit(ctx.organization.id, 'rule.enabled')).toHaveLength(1);
      const disabled = await audit(ctx.organization.id, 'rule.disabled');
      expect(disabled).toHaveLength(1);
      expect(disabled[0].metadata).toMatchObject({ via: 'mcp' });
    });

    it('refuses to enable at sigma.max_active_rules and leaves the rule disabled', async () => {
      const ctx = await createTestContext();
      await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: ctx.project.id }); // enabled by default
      const second = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      await db.updateTable('sigma_rules').set({ enabled: false }).where('id', '=', second.id).execute();
      await setLimit(ctx.organization.id, 'sigma.max_active_rules', 1);
      const res = await call(await orgToken(ctx), 'set_sigma_rule_enabled', { ruleId: second.id, enabled: true });
      expect(res.isError).toBe(true);
      const row = await db.selectFrom('sigma_rules').select('enabled').where('id', '=', second.id).executeTakeFirstOrThrow();
      expect(row.enabled).toBe(false);
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('enabling an already enabled rule at the cap is not refused', async () => {
      const ctx = await createTestContext();
      const rule = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      await setLimit(ctx.organization.id, 'sigma.max_active_rules', 1);
      const res = await call(await orgToken(ctx), 'set_sigma_rule_enabled', { ruleId: rule.id, enabled: true });
      expect(res.isError).toBe(false);
    });

    it('an organization-wide rule needs full reach; an unreachable or foreign rule is not found', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      const hiddenProject = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const wide = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: null });
      const hidden = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: hiddenProject.id });
      const foreign = await createTestSigmaRule({ organizationId: other.organization.id, projectId: other.project.id });
      const h = await orgToken(ctx, { allProjects: false, projectIds: [ctx.project.id] });
      for (const r of [wide, hidden, foreign]) {
        const res = await call(h, 'set_sigma_rule_enabled', { ruleId: r.id, enabled: false });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('not found or not accessible');
        const row = await db.selectFrom('sigma_rules').select('enabled').where('id', '=', r.id).executeTakeFirstOrThrow();
        expect(row.enabled).toBe(true);
      }
      expect(await auditCount(ctx.organization.id)).toBe(0);
      const full = await call(await orgToken(ctx), 'set_sigma_rule_enabled', { ruleId: wide.id, enabled: false });
      expect(full.isError).toBe(false);
    });
  });

  describe('set_sigma_rule_state', () => {
    it('moves a rule to test, shows it and says in the audit log that it stopped notifying', async () => {
      const ctx = await createTestContext();
      const rule = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      const h = await orgToken(ctx);
      const moved = await call(h, 'set_sigma_rule_state', { ruleId: rule.id, state: 'test' });
      expect(moved.data.rule).toMatchObject({ state: 'test', enabled: false });
      const [entry] = await audit(ctx.organization.id, 'rule.disabled');
      expect(entry.metadata).toMatchObject({ via: 'mcp', state: 'test', from: 'production' });

      const listed = await call(h, 'list_sigma_rules', { projectId: ctx.project.id, state: 'test' });
      expect(listed.data.rules.map((r: { id: string }) => r.id)).toEqual([rule.id]);
      const enabled = await call(h, 'set_sigma_rule_enabled', { ruleId: rule.id, enabled: true });
      expect(enabled.data.rule).toMatchObject({ state: 'production', enabled: true });
    });

    it('holds the plan limit, the role and the reach', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      const off = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      await db.updateTable('sigma_rules').set({ state: 'off' }).where('id', '=', off.id).execute();
      await setLimit(ctx.organization.id, 'sigma.max_active_rules', 1);
      expect((await call(await orgToken(ctx), 'set_sigma_rule_state', { ruleId: off.id, state: 'test' })).isError).toBe(true);
      expect((await call(await orgToken(ctx), 'set_sigma_rule_state', { ruleId: off.id, state: 'draft' })).isError).toBe(false);

      const member = await roleUser(ctx, 'member');
      const refused = await call(await userToken(member.id), 'set_sigma_rule_state', { ruleId: off.id, state: 'off' });
      expect(refused.text).toContain('owner or admin');
      const foreign = await call(await orgToken(other), 'set_sigma_rule_state', { ruleId: off.id, state: 'off' });
      expect(foreign.text).toContain('not found or not accessible');
      const row = await db.selectFrom('sigma_rules').select('state').where('id', '=', off.id).executeTakeFirstOrThrow();
      expect(row.state).toBe('draft');
    });
  });

  describe('set_sigma_rule_enabled with tuned projects', () => {
    it('needs every project the rule runs in, except deleted ones for the whole organization', async () => {
      const ctx = await createTestContext();
      const second = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const rule = await createTestSigmaRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      await db
        .insertInto('sigma_rule_overrides')
        .values({ sigma_rule_id: rule.id, organization_id: ctx.organization.id, project_ids: [ctx.project.id, second.id] })
        .execute();
      const partial = await orgToken(ctx, { allProjects: false, projectIds: [ctx.project.id] });
      const refused = await call(partial, 'set_sigma_rule_enabled', { ruleId: rule.id, enabled: false });
      expect(refused.isError).toBe(true);
      await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', second.id).execute();
      const full = await call(await orgToken(ctx), 'set_sigma_rule_enabled', { ruleId: rule.id, enabled: false });
      expect(full.isError).toBe(false);
    });
  });

  describe('enable_detection_pack', () => {
    it('refuses a member personal token and creates no rules', async () => {
      const ctx = await createTestContext();
      const member = await roleUser(ctx, 'member');
      const res = await call(await userToken(member.id), 'enable_detection_pack', { packId: PACK_ID });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('owner or admin');
      const rules = await db.selectFrom('sigma_rules').select('id').where('organization_id', '=', ctx.organization.id).execute();
      expect(rules).toHaveLength(0);

      const admin = await roleUser(ctx, 'admin');
      expect((await call(await userToken(admin.id), 'enable_detection_pack', { packId: PACK_ID })).isError).toBe(false);
    });

    it('enables a pack (org-wide rules, no recipients or webhook) with an audit row', async () => {
      const ctx = await createTestContext();
      const channel = await notificationChannelsService.createChannel(ctx.organization.id, {
        name: 'Mail',
        type: 'email',
        config: { recipients: ['ops@example.com'] },
      });
      const h = await orgToken(ctx);
      const on = await call(h, 'enable_detection_pack', { packId: PACK_ID, channelIds: [channel.id] });
      expect(on.isError).toBe(false);
      expect(on.data.pack).toMatchObject({ id: PACK_ID, enabled: true });
      expect(on.text).not.toContain('ops@example.com');
      const rules = await db.selectFrom('sigma_rules').selectAll().where('organization_id', '=', ctx.organization.id).execute();
      expect(rules.length).toBeGreaterThan(0);
      for (const r of rules) {
        expect(r.project_id).toBeNull();
        expect(r.email_recipients).toEqual([]);
        expect(r.webhook_url).toBeNull();
      }
      const links = await db.selectFrom('sigma_rule_channels').select('channel_id').execute();
      expect(links.length).toBe(rules.length);
      const enabledAudit = await audit(ctx.organization.id, 'detectionpack.enabled');
      expect(enabledAudit).toHaveLength(1);
      expect(enabledAudit[0].resource_id).toBe(PACK_ID);
      expect(enabledAudit[0].metadata).toMatchObject({ via: 'mcp' });
    });

    it('has no disable path: set_detection_pack_enabled is gone and enabled is rejected', async () => {
      const ctx = await createTestContext();
      const h = await orgToken(ctx);
      const listed = await raw(h, 'tools/list');
      const tools = listed.result.tools as { name: string; description: string; inputSchema: { properties: Record<string, unknown> } }[];
      expect(tools.map((t) => t.name)).not.toContain('set_detection_pack_enabled');
      const tool = tools.find((t) => t.name === 'enable_detection_pack');
      expect(tool?.inputSchema.properties).not.toHaveProperty('enabled');
      expect(tool?.description).toContain('only from the LogTide UI');
      const res = await call(h, 'enable_detection_pack', { packId: PACK_ID, enabled: false });
      expect(res.isError).toBe(true);
      const rules = await db.selectFrom('sigma_rules').select('id').where('organization_id', '=', ctx.organization.id).execute();
      expect(rules).toHaveLength(0);
    });

    it('keeps custom thresholds of an activation that was disabled earlier', async () => {
      const ctx = await createTestContext();
      const thresholds = { 'high-error-rate': { threshold: 99 } };
      await db
        .insertInto('detection_pack_activations')
        .values({
          organization_id: ctx.organization.id,
          pack_id: PACK_ID,
          enabled: false,
          custom_thresholds: JSON.stringify(thresholds),
        } as never)
        .execute();
      const res = await call(await orgToken(ctx), 'enable_detection_pack', { packId: PACK_ID });
      expect(res.isError).toBe(false);
      const row = await db
        .selectFrom('detection_pack_activations')
        .selectAll()
        .where('organization_id', '=', ctx.organization.id)
        .where('pack_id', '=', PACK_ID)
        .executeTakeFirstOrThrow();
      expect(row.enabled).toBe(true);
      expect(row.custom_thresholds).toEqual(thresholds);
    });

    it('de-duplicates channelIds instead of failing on the unique constraint', async () => {
      const ctx = await createTestContext();
      const channel = await notificationChannelsService.createChannel(ctx.organization.id, {
        name: 'Mail',
        type: 'email',
        config: { recipients: ['ops@example.com'] },
      });
      const res = await call(await orgToken(ctx), 'enable_detection_pack', { packId: PACK_ID, channelIds: [channel.id, channel.id] });
      expect(res.isError).toBe(false);
      const rules = await db.selectFrom('sigma_rules').select('id').where('organization_id', '=', ctx.organization.id).execute();
      const links = await db.selectFrom('sigma_rule_channels').select('channel_id').execute();
      expect(links.length).toBe(rules.length);
    });

    it('returns "already enabled" as a tool error without a second audit row', async () => {
      const ctx = await createTestContext();
      const h = await orgToken(ctx);
      expect((await call(h, 'enable_detection_pack', { packId: PACK_ID })).isError).toBe(false);
      const again = await call(h, 'enable_detection_pack', { packId: PACK_ID });
      expect(again.isError).toBe(true);
      expect(again.text).toContain('already enabled');
      expect(await audit(ctx.organization.id, 'detectionpack.enabled')).toHaveLength(1);
    });

    it('refuses an unknown pack and a channel of another organization, creating nothing', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      const foreign = await notificationChannelsService.createChannel(other.organization.id, {
        name: 'Foreign',
        type: 'email',
        config: { recipients: ['x@example.com'] },
      });
      const h = await orgToken(ctx);
      const unknown = await call(h, 'enable_detection_pack', { packId: 'nope' });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toContain('not found');
      const bad = await call(h, 'enable_detection_pack', { packId: PACK_ID, channelIds: [foreign.id] });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain('destinations do not belong');
      const rules = await db.selectFrom('sigma_rules').select('id').where('organization_id', '=', ctx.organization.id).execute();
      expect(rules).toHaveLength(0);
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('is refused for partial reach and writes nothing', async () => {
      const ctx = await createTestContext();
      await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const h = await orgToken(ctx, { allProjects: false, projectIds: [ctx.project.id] });
      const res = await call(h, 'enable_detection_pack', { packId: PACK_ID });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('every project of the organization');
      const rules = await db.selectFrom('sigma_rules').select('id').where('organization_id', '=', ctx.organization.id).execute();
      expect(rules).toHaveLength(0);
    });

    it('is refused at sigma.max_active_rules', async () => {
      const ctx = await createTestContext();
      await setLimit(ctx.organization.id, 'sigma.max_active_rules', 1);
      const res = await call(await orgToken(ctx), 'enable_detection_pack', { packId: PACK_ID });
      expect(res.isError).toBe(true);
      const rules = await db.selectFrom('sigma_rules').select('id').where('organization_id', '=', ctx.organization.id).execute();
      expect(rules).toHaveLength(0);
      expect(await auditCount(ctx.organization.id)).toBe(0);
    });

    it('rejects webhookUrl and emailRecipients and has neither in the schema', async () => {
      const ctx = await createTestContext();
      const h = await orgToken(ctx);
      for (const extra of [{ webhookUrl: 'https://example.com/hook' }, { emailRecipients: ['a@example.com'] }]) {
        expect((await call(h, 'enable_detection_pack', { packId: PACK_ID, ...extra })).isError).toBe(true);
      }
      const listed = await raw(h, 'tools/list');
      const tool = (listed.result.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[]).find(
        (t) => t.name === 'enable_detection_pack',
      );
      expect(tool?.inputSchema.properties).not.toHaveProperty('webhookUrl');
      expect(tool?.inputSchema.properties).not.toHaveProperty('emailRecipients');
    });
  });
});
