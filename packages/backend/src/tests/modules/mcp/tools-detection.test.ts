/** Detectors, entities and exceptions through MCP: who may see and change what. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { incidentNotificationQueue } from '../../../queue/jobs/incident-notification.js';
import { createTestProject } from '../../helpers/factories.js';
import { quietConsole, setup, type Setup } from '../siem/grouping/helpers.js';
import { batch, enable, IP, riskIncidents } from '../siem/risk/helpers.js';
import { auditOf, mcpClient, orgToken, personIn, userToken } from './security-helpers.js';

const NAME = 'marker.rossi';
const PEOPLE = /only organization owners and admins/;
const ASKED = '203.0.113.7';

describe('MCP detection tools', () => {
  let app: FastifyInstance;
  const { call, tools } = mcpClient(() => app);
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

  const secondProject = (s: Setup) => createTestProject({ organizationId: s.orgId, userId: s.user.id });

  async function detector(s: Setup, over: Record<string, unknown> = {}) {
    return db
      .insertInto('detectors')
      .values({
        organization_id: s.orgId,
        type: 'impossible_travel',
        name: 'Travel',
        state: 'production',
        email_recipients: ['secret@example.com'],
        config: JSON.stringify({
          signIns: [{ name: 'SSH', query: 'service:sshd', userFields: ['user'], ipFields: ['ip'], geoField: 'geo' }],
          maxSpeedKmh: 900,
          minDistanceKm: 500,
          excludedUsers: ['shared.account'],
          vpnRanges: [],
          officeRanges: [],
        }),
        ...over,
      } as never)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  const question = (s: Setup, detectorId: string, ip = ASKED, status = 'pending') =>
    db
      .insertInto('detector_addresses')
      .values({ organization_id: s.orgId, detector_id: detectorId, ip, status, users: 4, incident_id: null, last_notice_at: null } as never)
      .execute();
  const addresses = (detectorId: string) =>
    db.selectFrom('detector_addresses').selectAll().where('detector_id', '=', detectorId).execute();
  const exceptions = (s: Setup) => db.selectFrom('sigma_rule_exceptions').selectAll().where('organization_id', '=', s.orgId).execute();

  it('offers the write tools only with write on security', async () => {
    const s = await setup();
    const names = ['create_exception', 'answer_detector_question'];
    const listed = await tools(await orgToken(s.orgId, s.user.id));
    for (const name of names) {
      expect(listed.find((t) => t.name === name)?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    }
    const readOnly = await orgToken(s.orgId, s.user.id, { write: false });
    const seen = (await tools(readOnly)).map((t) => t.name);
    for (const name of names) expect(seen).not.toContain(name);
    const rule = await s.rule();
    const refused = await call(readOnly, 'create_exception', {
      ruleId: rule.id, reason: 'x', conditions: [{ field: 'service', operator: 'equals', values: ['api'] }],
    });
    expect(refused.isError).toBe(true);
    expect(await exceptions(s)).toHaveLength(0);
  });

  describe('detectors', () => {
    it('says what one watches, its limits and its questions, and no recipient or excluded account', async () => {
      const s = await setup();
      const d = await detector(s);
      await question(s, d.id);
      await question(s, d.id, '203.0.113.8', 'office');
      const h = await userToken((await personIn(s.orgId, 'member')).id);

      const list = await call(h, 'list_detectors');
      expect(list.data).toMatchObject({ total: 1, detectors: [{ id: d.id, kind: 'impossible_travel', state: 'production', questionsWaiting: 1 }] });
      expect(list.data.detectors[0].watches).toContain('SSH');

      const one = await call(h, 'get_detector', { detectorId: d.id });
      expect(one.data.detector.settings).toContain('900 km per hour');
      expect(one.data.cannotSee).toContain('sign-ins');
      expect(one.data.questions).toEqual([{ address: ASKED, usersSeen: 4, incidentId: null, askedAt: expect.any(String) }]);
      expect(one.data).toMatchObject({ questionsTotal: 1, findings: [], findingsTotal: 0 });
      expect(list.text + one.text).not.toMatch(/secret@example|shared\.account/);
    });

    it('keeps detectors of the organization, of other projects and of others out of reach', async () => {
      const s = await setup();
      const other = await secondProject(s);
      const wide = await detector(s);
      const hidden = await detector(s, { project_id: other.id });
      const mine = await detector(s, { project_id: s.projectId });
      const partial = await orgToken(s.orgId, s.user.id, { projectIds: [s.projectId] });
      expect((await call(partial, 'list_detectors')).data.detectors.map((d: any) => d.id)).toEqual([mine.id]);
      const stranger = await setup();
      const outside = await orgToken(stranger.orgId, stranger.user.id);
      for (const [h, id] of [[partial, wide.id], [partial, hidden.id], [outside, mine.id]] as const) {
        const res = await call(h, 'get_detector', { detectorId: id });
        expect(res).toMatchObject({ isError: true, text: 'Detector not found or not accessible' });
      }
    });

    it('names only the services of reachable projects', async () => {
      const s = await setup();
      const other = await secondProject(s);
      const d = await detector(s, {
        type: 'log_volume',
        project_id: s.projectId,
        config: JSON.stringify({
          services: [{ projectId: s.projectId, service: 'checkout' }, { projectId: other.id, service: 'payroll' }],
          timezone: 'UTC',
          sensitivity: 'medium',
        }),
      });
      const partial = await orgToken(s.orgId, s.user.id, { projectIds: [s.projectId] });
      const res = await call(partial, 'get_detector', { detectorId: d.id });
      expect(res.data.status).toMatchObject({ servicesTotal: 1, services: [{ service: 'checkout', status: 'starting' }] });
      expect(res.text).not.toContain('payroll');
    });

    it('an admin answers a question once, with an entry in the audit log', async () => {
      const s = await setup();
      const d = await detector(s);
      await question(s, d.id);
      const admin = await personIn(s.orgId, 'admin');
      const h = await userToken(admin.id);
      const res = await call(h, 'answer_detector_question', { detectorId: d.id, address: ASKED, answer: 'vpn' });
      expect(res.data).toEqual({ detectorId: d.id, address: ASKED, answer: 'vpn', questionsLeft: 0 });
      expect(await addresses(d.id)).toMatchObject([{ status: 'vpn', decided_by: admin.id }]);
      expect(await auditOf(s.orgId, 'detector.address_changed')).toMatchObject([
        { user_id: admin.id, resource_id: d.id, metadata: { via: 'mcp', ip: ASKED, status: 'vpn' } },
      ]);
      // Neither a decided address nor one nobody asked about.
      for (const address of [ASKED, '203.0.113.99']) {
        const again = await call(h, 'answer_detector_question', { detectorId: d.id, address, answer: 'attack' });
        expect(again.text).toBe('No question about this address is waiting for an answer');
      }
      expect(await addresses(d.id)).toMatchObject([{ status: 'vpn' }]);
    });

    it('"not now" leaves no decision; members and organization tokens are refused', async () => {
      const s = await setup();
      const d = await detector(s);
      await question(s, d.id);
      const args = { detectorId: d.id, address: ASKED, answer: 'not_now' };
      const member = await call(await userToken((await personIn(s.orgId, 'member')).id), 'answer_detector_question', args);
      expect(member.text).toMatch(/owner or admin/);
      const org = await call(await orgToken(s.orgId, s.user.id), 'answer_detector_question', args);
      expect(org.text).toMatch(/personal access tokens only/);
      expect(await addresses(d.id)).toHaveLength(1);
      expect((await call(await userToken(s.user.id), 'answer_detector_question', args)).isError).toBe(false);
      expect(await addresses(d.id)).toHaveLength(0);
    });
  });

  describe('entities', () => {
    async function scored() {
      const s = await setup();
      await enable(s, { entities: true, users: true });
      const [noisy, quiet] = [await s.rule('low', 'Noisy'), await s.rule('medium', 'Quiet')];
      await batch(s, [
        { rule: noisy, ip: IP, metadata: { user: NAME } },
        { rule: noisy, ip: IP, metadata: { user: NAME } },
        { rule: quiet, ip: IP, metadata: { user: NAME } },
      ]);
      return { s, noisy, quiet };
    }

    it('says why an address has its score, by rule', async () => {
      const { s, noisy, quiet } = await scored();
      const h = await userToken((await personIn(s.orgId, 'member')).id);
      const list = await call(h, 'list_entities', { type: 'ip' });
      expect(list.data).toMatchObject({ total: 1, hasMore: false, entities: [{ type: 'ip', value: IP, projectId: s.projectId }] });
      const { entity } = (await call(h, 'get_entity', { type: 'ip', value: IP })).data;
      expect(entity.score).toBe(list.data.entities[0].score);
      expect(entity.change24h).toBe(entity.score);
      expect(entity.threshold).toBeGreaterThan(0);
      const why = new Map<string, any>(entity.why.map((r: any) => [r.ruleId, r]));
      expect(why.get(noisy.id)).toMatchObject({ title: 'Noisy', times: 2 });
      expect(why.get(quiet.id)).toMatchObject({ title: 'Quiet', times: 1 });
      expect(why.get(noisy.id).first <= why.get(noisy.id).last).toBe(true);
      expect(entity.why.reduce((sum: number, r: any) => sum + r.points, 0) + entity.others.points).toBe(entity.score);
    });

    it('shows people to owners, admins and organization tokens only, by no way to members', async () => {
      const { s } = await scored();
      const admin = await personIn(s.orgId, 'admin');
      for (const h of [await userToken(s.user.id), await userToken(admin.id), await orgToken(s.orgId, s.user.id)]) {
        expect((await call(h, 'list_entities', { type: 'user' })).data.entities).toMatchObject([{ value: NAME }]);
        expect((await call(h, 'get_entity', { type: 'user', value: NAME })).data.entity.value).toBe(NAME);
      }
      const member = await userToken((await personIn(s.orgId, 'member')).id);
      const all = await call(member, 'list_entities');
      const searched = await call(member, 'list_entities', { search: 'marker' });
      const asked = await call(member, 'list_entities', { type: 'user' });
      expect(searched.data).toMatchObject({ total: 0, entities: [] });
      expect(asked.data).toMatchObject({ total: 0, entities: [] });
      expect(all.text + searched.text + asked.text).not.toContain('marker');
      // The refusal is the same whether the account exists or not.
      const real = await call(member, 'get_entity', { type: 'user', value: NAME });
      const made = await call(member, 'get_entity', { type: 'user', value: 'nobody' });
      expect(real.isError).toBe(true);
      expect(real.text).toMatch(PEOPLE);
      expect(real.text).toBe(made.text);
      // A former admin is a member at once.
      const h = await userToken(admin.id);
      await db.updateTable('organization_members').set({ role: 'member' }).where('organization_id', '=', s.orgId).where('user_id', '=', admin.id).execute();
      expect((await call(h, 'get_entity', { type: 'user', value: NAME })).text).toMatch(PEOPLE);
    });

    it('names the account of a risk incident to owners and admins only', async () => {
      const s = await setup();
      await enable(s, { entities: false, users: true });
      const hits = [];
      for (let i = 1; i <= 20; i++) hits.push({ rule: await s.rule('low'), ip: `198.51.100.${i}`, metadata: { user: NAME } });
      await batch(s, hits);
      const [incident] = await riskIncidents(s.orgId);
      const owner = await userToken(s.user.id);
      const member = await userToken((await personIn(s.orgId, 'member')).id);
      expect((await call(owner, 'get_incident', { incidentId: incident.id })).data.incident.riskAccount).toBe(NAME);
      const listed = (await call(owner, 'list_incidents')).data.incidents.find((i: any) => i.id === incident.id);
      expect(listed.riskAccount).toBe(NAME);
      const answers = [
        await call(member, 'list_incidents'),
        await call(member, 'get_incident', { incidentId: incident.id }),
        await call(member, 'update_incident', { incidentId: incident.id, severity: 'low' }),
      ];
      for (const a of answers) {
        expect(a.isError).toBe(false);
        expect(a.text).not.toContain('marker');
        expect(a.text).not.toContain('riskAccount');
      }
    });

    it('marks a TLP:RED incident of an entity', async () => {
      const { s, quiet } = await scored();
      const ids = await batch(s, [{ rule: await s.rule('critical'), ip: IP }]);
      expect(ids).toHaveLength(1);
      await db.updateTable('incidents').set({ tlp: 'RED' }).where('organization_id', '=', s.orgId).execute();
      const res = await call(await userToken(s.user.id), 'get_entity', { type: 'ip', value: IP });
      expect(quiet.id).toBeTruthy();
      expect(res.data.incidents.length).toBeGreaterThan(0);
      for (const i of res.data.incidents) expect(i).toMatchObject({ tlp: 'RED', handling: expect.any(String) });
    });

    it('stays within the projects and organization of the credential', async () => {
      const { s } = await scored();
      const other = await secondProject(s);
      const partial = await orgToken(s.orgId, s.user.id, { projectIds: [other.id] });
      expect((await call(partial, 'list_entities')).data.total).toBe(0);
      expect((await call(partial, 'get_entity', { type: 'ip', value: IP, projectId: s.projectId })).isError).toBe(true);
      expect((await call(partial, 'get_entity', { type: 'ip', value: IP, projectId: null })).isError).toBe(true);
      const stranger = await setup();
      const outside = await orgToken(stranger.orgId, stranger.user.id);
      expect((await call(outside, 'list_entities', { organizationId: s.orgId })).isError).toBe(true);
      expect((await call(outside, 'get_entity', { type: 'ip', value: IP, projectId: s.projectId })).text).toBe('Project not found or not accessible');
    });

    it('says so when the score is off', async () => {
      const s = await setup();
      const res = await call(await userToken(s.user.id), 'get_entity', { type: 'ip', value: IP });
      expect(res.text).toBe('The risk score is off for this type of entity');
    });
  });

  describe('exceptions', () => {
    const conditions = [{ field: 'entity.ip', operator: 'equals', values: [IP] }];
    /** Both calls: shown, then agreed to. */
    async function add(h: Awaited<ReturnType<typeof userToken>>, args: Record<string, unknown>) {
      const shown = await call(h, 'create_exception', args);
      expect(shown.isError, shown.text).toBe(false);
      return call(h, 'create_exception', { ...args, confirm: shown.data.confirm });
    }

    it('says what it would hold back before anything is saved, and saves only what was shown', async () => {
      const s = await setup();
      const rule = await s.rule('low', 'Port scan');
      await batch(s, [{ rule, ip: IP }, { rule, ip: '81.2.69.161' }]);
      const h = await userToken(s.user.id);
      const args = { ruleId: rule.id, conditions, reason: 'Our scanner' };
      const shown = await call(h, 'create_exception', args);
      expect(shown.data).toMatchObject({
        created: false,
        confirm: expect.any(String),
        wouldHaveHeldBack: { detections: 1, outOf: 2, days: 30, partial: false },
      });
      expect(await exceptions(s)).toHaveLength(0);
      const wider = { ...args, conditions: [{ field: 'service', operator: 'equals', values: ['api'] }], confirm: shown.data.confirm };
      expect((await call(h, 'create_exception', wider)).data).toMatchObject({
        created: false, reason: expect.any(String), wouldHaveHeldBack: { detections: 2, warning: expect.any(String) },
      });
      expect(await exceptions(s)).toHaveLength(0);
      expect((await call(h, 'create_exception', { ...args, confirm: shown.data.confirm })).data.created).toBe(true);
      expect((await call(h, 'create_exception', { ...args, confirm: shown.data.confirm })).data.created).toBe(false);
      expect(await exceptions(s)).toHaveLength(1);
    });

    it('an owner adds one, sees what it would have held back, and members read who and why', async () => {
      const s = await setup();
      const rule = await s.rule('low', 'Port scan');
      await batch(s, [{ rule, ip: IP }, { rule, ip: '81.2.69.161' }]);
      const res = await add(await userToken(s.user.id), { ruleId: rule.id, conditions, reason: 'Our scanner' });
      expect(res.isError, res.text).toBe(false);
      const days = (new Date(res.data.exception.expiresAt).getTime() - Date.now()) / 86_400_000;
      expect(Math.round(days)).toBe(30);
      expect(await auditOf(s.orgId, 'rule.updated')).toMatchObject([
        { user_id: s.user.id, resource_type: 'sigma_rule', resource_id: rule.id, metadata: { via: 'mcp', exception: 'added' } },
      ]);

      const member = await userToken((await personIn(s.orgId, 'member')).id);
      const list = await call(member, 'list_exceptions', { ruleId: rule.id });
      expect(list.data).toMatchObject({
        total: 1,
        hasMore: false,
        exceptions: [{ ruleTitle: 'Port scan', reason: 'Our scanner', createdBy: s.user.name, active: true, heldBack: 0, conditions }],
      });
      expect(list.text).not.toContain(s.user.email);
    });

    it('works on a detector, with an end date or none', async () => {
      const s = await setup();
      const d = await detector(s);
      const h = await userToken(s.user.id);
      const expiresAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
      const dated = await add(h, { ruleId: d.id, conditions, reason: 'Trip', expiresAt });
      expect(dated.data.exception).toMatchObject({ sourceKind: 'detector', expiresAt });
      const forever = await add(h, { ruleId: d.id, conditions, reason: 'Office', expiresAt: null });
      expect(forever.data.exception.expiresAt).toBeNull();
      expect((await auditOf(s.orgId, 'rule.updated')).map((a) => a.resource_type)).toEqual(['detector', 'detector']);
    });

    it('refuses one without a reason, in the past or that would ignore everything', async () => {
      const s = await setup();
      const rule = await s.rule();
      const h = await userToken(s.user.id);
      const levels = ['debug', 'info', 'warn', 'error', 'critical'];
      const wide = [
        [{ field: 'level', operator: 'in', values: levels }],
        [{ field: 'entity.ip', operator: 'cidr', values: ['0.0.0.0/0'] }],
        [{ field: 'entity.ip', operator: 'cidr', values: ['0.0.0.0/1', '128.0.0.0/1'] }],
        [{ field: 'message', operator: 'contains', values: [' '] }],
      ];
      for (const c of wide) {
        expect((await call(h, 'create_exception', { ruleId: rule.id, conditions: c, reason: 'x' })).text).toMatch(/ignore everything/);
      }
      expect((await call(h, 'create_exception', { ruleId: rule.id, conditions: [], reason: 'x' })).isError).toBe(true);
      expect((await call(h, 'create_exception', { ruleId: rule.id, conditions })).isError).toBe(true);
      expect((await call(h, 'create_exception', { ruleId: rule.id, conditions, reason: '  ' })).isError).toBe(true);
      expect((await call(h, 'create_exception', { ruleId: rule.id, conditions, reason: 'x', expiresAt: '2020-01-01T00:00:00Z' })).isError).toBe(true);
      expect(await exceptions(s)).toHaveLength(0);
    });

    it('is refused to members, organization tokens, and out of reach', async () => {
      const s = await setup();
      const other = await secondProject(s);
      const rule = await s.rule();
      const args = { ruleId: rule.id, conditions, reason: 'x' };
      const stranger = await setup();
      const refused = [
        [await userToken((await personIn(s.orgId, 'member')).id), /owner or admin/],
        [await orgToken(s.orgId, s.user.id), /personal access tokens only/],
        [await userToken(s.user.id, { projectIds: [other.id] }), /not found or not accessible/],
        [await userToken(stranger.user.id), /not found or not accessible/],
      ] as const;
      for (const [h, why] of refused) expect((await call(h, 'create_exception', args)).text).toMatch(why);
      expect(await exceptions(s)).toHaveLength(0);
    });

    it('lists only those of reachable projects, page by page', async () => {
      const s = await setup();
      const other = await secondProject(s);
      const h = await userToken(s.user.id);
      const rule = await s.rule();
      const d = await detector(s, { project_id: other.id });
      for (const ruleId of [rule.id, rule.id, d.id]) await add(h, { ruleId, conditions, reason: 'x' });
      const page = await call(h, 'list_exceptions', { limit: 2 });
      expect(page.data).toMatchObject({ total: 3, hasMore: true });
      expect(page.data.exceptions).toHaveLength(2);
      const partial = await orgToken(s.orgId, s.user.id, { projectIds: [other.id] });
      expect((await call(partial, 'list_exceptions')).data.exceptions.map((e: any) => e.ruleId)).toEqual([d.id]);
      expect((await call(partial, 'list_exceptions', { ruleId: rule.id })).text).toBe('Rule not found or not accessible');
      expect((await call(h, 'list_exceptions', { state: 'expired' })).data.total).toBe(0);
    });
  });
});
