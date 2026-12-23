import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import {
  truncateAllTables,
  createTestUser,
  createTestOrganization,
  createTestProject,
  createTestApiKey,
} from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const WEBHOOK = 'https://hooks.example.com/secret-path-123';

interface World {
  alice: { id: string };
  bob: { id: string };
  org: { id: string };
  p1: { id: string };
  p2: { id: string };
  p3: { id: string };
  ids: Record<string, string>;
}

describe('MCP security tools', () => {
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

  async function rpc(headers: Record<string, string>, method: string, params?: unknown) {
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
    const body = await rpc(headers, 'tools/call', { name, arguments: args });
    const text: string = body.result.content[0].text;
    return { isError: body.result.isError === true, text, data: body.result.isError ? null : JSON.parse(text) };
  }

  async function addIncident(w: Omit<World, 'ids'>, title: string, over: Record<string, unknown>) {
    const row = await db
      .insertInto('incidents')
      .values({
        organization_id: w.org.id,
        title,
        severity: 'high',
        source: 'sigma',
        description: 'desc',
        ...over,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function addRule(w: Omit<World, 'ids'>, title: string, over: Record<string, unknown>) {
    const row = await db
      .insertInto('sigma_rules')
      .values({
        organization_id: w.org.id,
        title,
        level: 'high',
        logsource: JSON.stringify({ product: 'linux' }),
        detection: JSON.stringify({ selection: { a: 'b' }, condition: 'selection' }),
        email_recipients: ['secret-recipient@example.com'],
        webhook_url: WEBHOOK,
        ...over,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function addDetection(
    w: Omit<World, 'ids'>,
    ruleId: string,
    projectId: string | null,
    over: Record<string, unknown> = {},
  ) {
    await db
      .insertInto('detection_events')
      .values({
        time: new Date(),
        organization_id: w.org.id,
        project_id: projectId,
        sigma_rule_id: ruleId,
        log_id: '00000000-0000-4000-8000-000000000001',
        severity: 'high',
        rule_title: 'Rule',
        service: 'svc',
        log_level: 'error',
        log_message: 'login failed',
        matched_fields: JSON.stringify({ user: 'root' }),
        ...over,
      } as never)
      .execute();
  }

  async function world(): Promise<World> {
    const alice = await createTestUser({ email: 'alice@example.com', name: 'Alice' });
    const bob = await createTestUser({ email: 'bob@example.com', name: 'Bob' });
    const org = await createTestOrganization({ ownerId: alice.id });
    await db
      .insertInto('organization_members')
      .values({ organization_id: org.id, user_id: bob.id, role: 'member' })
      .execute();
    const p1 = await createTestProject({ organizationId: org.id, userId: alice.id });
    const p2 = await createTestProject({ organizationId: org.id, userId: alice.id });
    const p3 = await createTestProject({ organizationId: org.id, userId: alice.id });
    const w = { alice, bob, org, p1, p2, p3 };
    const ids: Record<string, string> = {
      incP1: await addIncident(w, 'Inc P1', { project_id: p1.id, assignee_id: alice.id }),
      incP2: await addIncident(w, 'Inc P2', { project_id: p2.id }),
      incOrg: await addIncident(w, 'Inc project-less', { project_id: null, source: 'manual' }),
      rP1: await addRule(w, 'Rule P1', { project_id: p1.id }),
      rP2: await addRule(w, 'Rule P2', { project_id: p2.id }),
      rOrg: await addRule(w, 'Rule org-wide', { project_id: null }),
    };
    await db
      .insertInto('incident_comments')
      .values({ incident_id: ids.incP1, user_id: bob.id, comment: 'looking into it' })
      .execute();
    await db
      .insertInto('incident_history')
      .values({
        incident_id: ids.incP1,
        user_id: alice.id,
        action: 'assignment_change',
        field_name: 'assignee_id',
        old_value: null,
        new_value: 'bob@example.com',
      })
      .execute();
    // Detections linked to the P1 incident from P1, P2 and no project.
    await addDetection(w, ids.rP1, p1.id, { incident_id: ids.incP1, rule_title: 'det-p1' });
    await addDetection(w, ids.rP1, p2.id, { incident_id: ids.incP1, rule_title: 'det-other-project' });
    await addDetection(w, ids.rP1, null, { incident_id: ids.incP1, rule_title: 'det-projectless' });
    await addDetection(w, ids.rP2, p2.id, { rule_title: 'det-p2' });
    await addDetection(w, ids.rOrg, null, { rule_title: 'det-orgwide' });
    return { ...w, ids };
  }

  async function token(w: World, projectIds: string[], scopes = ['security'], type: 'org' | 'user' = 'org') {
    const { token: t } = (await accessTokensService.create({
      ownerType: type === 'org' ? 'organization' : 'user',
      organizationId: type === 'org' ? w.org.id : null,
      userId: type === 'org' ? null : w.alice.id,
      createdBy: w.alice.id,
      name: 't',
      scopes: scopes as never,
      allProjects: false,
      projectIds,
      expiresAt: null,
    })) as { token: string };
    return { authorization: `Bearer ${t}` };
  }

  const all = (w: World) => [w.p1.id, w.p2.id, w.p3.id];
  const titles = (list: { title: string }[]) => list.map((x) => x.title).sort();

  it('registers the tools only for tokens with the security kind', async () => {
    const w = await world();
    const tools = (b: { result: { tools: { name: string }[] } }) => b.result.tools.map((t) => t.name).sort();
    expect(tools(await rpc(await token(w, [w.p1.id]), 'tools/list'))).toEqual([
      'get_attack_coverage',
      'get_attack_technique',
      'get_compliance_report',
      'get_coverage_next_steps',
      'get_detector',
      'get_entity',
      'get_incident',
      'get_sigma_rule',
      'list_detection_packs',
      'list_detections',
      'list_detectors',
      'list_entities',
      'list_exceptions',
      'list_incidents',
      'list_projects',
      'list_sigma_rules',
      'security_overview',
    ]);
    expect(tools(await rpc(await token(w, [w.p1.id], ['logs']), 'tools/list'))).not.toContain('list_incidents');
    const gated = await call(await token(w, [w.p1.id], ['logs']), 'list_incidents', {});
    expect(gated.isError).toBe(true);
  });

  it('an API key cannot see the security tools', async () => {
    const w = await world();
    const key = await createTestApiKey({ projectId: w.p1.id });
    const body = await rpc({ 'x-api-key': key.plainKey }, 'tools/list');
    const names = body.result.tools.map((t: { name: string }) => t.name);
    for (const n of ['list_incidents', 'get_incident', 'list_sigma_rules', 'list_detection_packs']) {
      expect(names).not.toContain(n);
    }
  });

  it('list_incidents: partial reach never shows other projects or project-less incidents', async () => {
    const w = await world();
    const h = await token(w, [w.p1.id]);
    const res = await call(h, 'list_incidents', {});
    expect(titles(res.data.incidents)).toEqual(['Inc P1']);
    expect((await call(h, 'list_incidents', { projectId: w.p2.id })).isError).toBe(true);
    const two = await call(await token(w, [w.p1.id, w.p2.id]), 'list_incidents', {});
    expect(titles(two.data.incidents)).toEqual(['Inc P1', 'Inc P2']);
    const one = await call(await token(w, [w.p1.id, w.p2.id]), 'list_incidents', { projectId: w.p2.id });
    expect(titles(one.data.incidents)).toEqual(['Inc P2']);
  });

  it('list_incidents: full reach lists the whole organization including project-less ones', async () => {
    const w = await world();
    const h = await token(w, all(w));
    // Every project of the organization is reached.
    const res = await call(h, 'list_incidents', {});
    expect(titles(res.data.incidents)).toEqual(['Inc P1', 'Inc P2', 'Inc project-less']);
    const manual = await call(h, 'list_incidents', { source: 'manual' });
    expect(titles(manual.data.incidents)).toEqual(['Inc project-less']);
  });

  it('get_incident: other project, project-less (partial) and unknown ids answer the same', async () => {
    const w = await world();
    const h = await token(w, [w.p1.id]);
    const unknown = await call(h, 'get_incident', { incidentId: '00000000-0000-4000-8000-0000000000aa' });
    expect(unknown.isError).toBe(true);
    for (const id of [w.ids.incP2, w.ids.incOrg]) {
      const res = await call(h, 'get_incident', { incidentId: id });
      expect(res.isError).toBe(true);
      expect(res.text).toBe(unknown.text);
    }
    expect((await call(h, 'get_incident', { incidentId: w.ids.incP1 })).isError).toBe(false);
  });

  it('get_incident: project-less incident is visible with full reach', async () => {
    const w = await world();
    const res = await call(await token(w, all(w)), 'get_incident', { incidentId: w.ids.incOrg });
    expect(res.isError).toBe(false);
    expect(res.data.incident.title).toBe('Inc project-less');
  });

  it('get_incident: names only, detections limited to projects in the context', async () => {
    const w = await world();
    const partial = await call(await token(w, [w.p1.id]), 'get_incident', { incidentId: w.ids.incP1 });
    expect(partial.data.incident.assigneeName).toBe('Alice');
    expect(partial.data.comments[0].authorName).toBe('Bob');
    expect(partial.data.history[0].actorName).toBe('Alice');
    expect(partial.data.history[0].newValue).toBeNull();
    expect(partial.data.detections.map((d: { ruleTitle: string }) => d.ruleTitle)).toEqual(['det-p1']);
    for (const bad of ['alice@example.com', 'bob@example.com', w.alice.id, w.bob.id]) {
      expect(partial.text).not.toContain(bad);
    }
    const full = await call(await token(w, all(w)), 'get_incident', { incidentId: w.ids.incP1 });
    expect(full.data.detections.map((d: { ruleTitle: string }) => d.ruleTitle).sort()).toEqual([
      'det-other-project',
      'det-p1',
      'det-projectless',
    ]);
  });

  it('get_incident: IP reputation goes through an allowlist', async () => {
    const w = await world();
    const id = await addIncident(w, 'With ip', {
      project_id: w.p1.id,
      ip_reputation: JSON.stringify({
        '203.0.113.9': { ip: '203.0.113.9', reputation: 'malicious', source: 'IPsum', internalNote: 'LEAK' },
      }),
      geo_data: JSON.stringify({ '203.0.113.9': { ip: '203.0.113.9', country: 'Nowhere', latitude: 1, longitude: 2, extra: 'LEAK' } }),
    });
    const res = await call(await token(w, [w.p1.id]), 'get_incident', { incidentId: id });
    expect(res.data.incident.ipReputation['203.0.113.9'].reputation).toBe('malicious');
    expect(res.data.incident.geoData['203.0.113.9'].country).toBe('Nowhere');
    expect(res.text).not.toContain('LEAK');
  });

  describe('incidents spanning projects', () => {
    const SECRETS = ['4242', '198.51.100.77', 'T9999.9', 'only-foreign-svc', 'from 4242 detection events'];

    async function seedCross(w: World) {
      const aggregates = {
        detection_count: 4242,
        description: 'from 4242 detection events',
        affected_services: ['only-foreign-svc'],
        mitre_techniques: ['T9999.9'],
        mitre_tactics: ['only-foreign-tactic'],
        ip_reputation: JSON.stringify({ '198.51.100.77': { ip: '198.51.100.77', reputation: 'malicious', source: 'IPsum' } }),
        geo_data: JSON.stringify({ '198.51.100.77': { ip: '198.51.100.77', country: 'Foreign', source: 'GeoLite2' } }),
        time_window_start: new Date('2026-01-01T00:00:00Z'),
        time_window_end: new Date('2026-01-02T00:00:00Z'),
      };
      await db.updateTable('incidents').set(aggregates as never).where('id', '=', w.ids.incP1).execute();
      const clean = await addIncident(w, 'Inc clean', { project_id: w.p1.id, ...aggregates });
      await addDetection(w, w.ids.rP1, w.p1.id, { incident_id: clean, service: 'only-foreign-svc' });
      return clean;
    }

    it('partial reach: aggregates of a cross-project incident are hidden in both tools', async () => {
      const w = await world();
      const clean = await seedCross(w);
      const h = await token(w, [w.p1.id]);
      const list = await call(h, 'list_incidents', {});
      const cross = list.data.incidents.find((i: { title: string }) => i.title === 'Inc P1');
      expect(cross.crossProject).toBe(true);
      expect(cross).not.toHaveProperty('detectionCount');
      expect(cross.severity).toBe('high');
      expect(cross.lastEventAt).toBeNull();
      const get = await call(h, 'get_incident', { incidentId: w.ids.incP1 });
      expect(get.data.incident.crossProject).toBe(true);
      expect(get.data.incident.description).toBeNull();
      expect(get.data.incident.lastEventAt).toBeNull();
      expect(get.data.incident.assigneeName).toBe('Alice');
      expect(get.data.detections.map((d: { ruleTitle: string }) => d.ruleTitle)).toEqual(['det-p1']);
      const listText = JSON.stringify(list.data.incidents.filter((i: { id: string }) => i.id === w.ids.incP1));
      for (const secret of SECRETS) {
        expect(listText).not.toContain(secret);
        expect(get.text).not.toContain(secret);
      }
      // Detections of the clean incident include the service name legitimately, so only check the aggregates.
      const cleanList = list.data.incidents.find((i: { id: string }) => i.id === clean);
      expect(cleanList.crossProject).toBe(false);
      expect(cleanList.detectionCount).toBe(4242);
      const cleanGet = await call(h, 'get_incident', { incidentId: clean });
      expect(cleanGet.data.incident.crossProject).toBe(false);
      expect(cleanGet.data.incident.ipReputation['198.51.100.77'].reputation).toBe('malicious');
      expect(cleanGet.data.incident.mitreTechniques).toEqual(['T9999.9']);
    });

    it('keeps the text of an edited description out of the history when another project is in it', async () => {
      const w = await world();
      await seedCross(w);
      const clean = await addIncident(w, 'clean one', { project_id: w.p1.id });
      for (const id of [w.ids.incP1, clean]) {
        await db
          .insertInto('incident_history')
          .values({
            incident_id: id,
            action: 'description_change',
            field_name: 'description',
            old_value: 'EDITEDBEFORE',
            new_value: 'EDITEDAFTER',
          })
          .execute();
      }
      const h = await token(w, [w.p1.id]);

      const cross = await call(h, 'get_incident', { incidentId: w.ids.incP1 });
      expect(cross.data.incident.crossProject).toBe(true);
      expect(cross.data.history.map((x: { action: string }) => x.action)).toContain('description_change');
      expect(cross.text).not.toContain('EDITED');

      const whole = await call(h, 'get_incident', { incidentId: clean });
      expect(whole.text).toContain('EDITEDBEFORE');
      expect(whole.text).toContain('EDITEDAFTER');
    });

    it('full reach: nothing is hidden', async () => {
      const w = await world();
      await seedCross(w);
      const h = await token(w, all(w));
      const list = await call(h, 'list_incidents', {});
      const cross = list.data.incidents.find((i: { title: string }) => i.title === 'Inc P1');
      expect(cross.crossProject).toBe(false);
      expect(cross.detectionCount).toBe(4242);
      expect(cross.lastEventAt).not.toBeNull();
      const get = await call(h, 'get_incident', { incidentId: w.ids.incP1 });
      expect(get.data.incident.lastEventAt).not.toBeNull();
      expect(get.data.incident.crossProject).toBe(false);
      for (const secret of SECRETS) expect(get.text).toContain(secret);
    });
  });

  describe('findIncidentIdsWithForeignDetections', () => {
    it('flags an incident whose only foreign detection has no project', async () => {
      const w = await world();
      const inc = await addIncident(w, 'null only', { project_id: w.p1.id });
      await addDetection(w, w.ids.rP1, w.p1.id, { incident_id: inc });
      await addDetection(w, w.ids.rP1, null, { incident_id: inc });
      const found = await incidentsService.findIncidentIdsWithForeignDetections(w.org.id, [inc], [w.p1.id]);
      expect([...found]).toEqual([inc]);
    });

    it('flags an incident whose only foreign detection is in another project, and not a clean one', async () => {
      const w = await world();
      const foreign = await addIncident(w, 'other project only', { project_id: w.p1.id });
      await addDetection(w, w.ids.rP1, w.p1.id, { incident_id: foreign });
      await addDetection(w, w.ids.rP1, w.p2.id, { incident_id: foreign });
      const clean = await addIncident(w, 'clean', { project_id: w.p1.id });
      await addDetection(w, w.ids.rP1, w.p1.id, { incident_id: clean });
      const empty = await addIncident(w, 'no detections', { project_id: w.p1.id });
      const found = await incidentsService.findIncidentIdsWithForeignDetections(
        w.org.id,
        [foreign, clean, empty],
        [w.p1.id],
      );
      expect([...found]).toEqual([foreign]);
    });

    it('with no reachable project every incident with a linked detection is returned', async () => {
      const w = await world();
      const none = await addIncident(w, 'none', { project_id: w.p1.id });
      const found = await incidentsService.findIncidentIdsWithForeignDetections(
        w.org.id,
        [w.ids.incP1, none],
        [],
      );
      expect([...found]).toEqual([w.ids.incP1]);
      expect((await incidentsService.findIncidentIdsWithForeignDetections(w.org.id, [], [w.p1.id])).size).toBe(0);
    });
  });

  it('list_detections: always one project, bounded raw content', async () => {
    const w = await world();
    await addDetection(w, w.ids.rP1, w.p1.id, {
      rule_title: 'long',
      log_message: 'x'.repeat(5000),
      matched_fields: JSON.stringify({ big: 'y'.repeat(2000) }),
    });
    const h = await token(w, [w.p1.id]);
    const res = await call(h, 'list_detections', {});
    const t = res.data.detections.map((d: { ruleTitle: string }) => d.ruleTitle);
    expect(t).toContain('det-p1');
    expect(t).not.toContain('det-p2');
    expect(t).not.toContain('det-orgwide');
    expect(t).not.toContain('det-projectless');
    const long = res.data.detections.find((d: { ruleTitle: string }) => d.ruleTitle === 'long');
    expect(long.logMessage.length).toBeLessThan(2200);
    expect(long.matchedFields.big.length).toBeLessThan(600);
    expect((await call(h, 'list_detections', { projectId: w.p2.id })).isError).toBe(true);
  });

  it('list_detections: two projects need an explicit project and never mix', async () => {
    const w = await world();
    const h = await token(w, [w.p1.id, w.p2.id]);
    expect((await call(h, 'list_detections', {})).isError).toBe(true);
    const res = await call(h, 'list_detections', { projectId: w.p2.id });
    expect(res.data.detections.map((d: { ruleTitle: string }) => d.ruleTitle).sort()).toEqual([
      'det-other-project',
      'det-p2',
    ]);
  });

  it('security_overview: counts only the picked project', async () => {
    const w = await world();
    const h = await token(w, [w.p1.id, w.p2.id]);
    const p1 = await call(h, 'security_overview', { projectId: w.p1.id });
    expect(p1.data.totalDetections).toBe(1);
    const p2 = await call(h, 'security_overview', { projectId: w.p2.id });
    expect(p2.data.totalDetections).toBe(2);
    expect((await call(h, 'security_overview', {})).isError).toBe(true);
  });

  it('list_sigma_rules: organization-wide rules only with full reach', async () => {
    const w = await world();
    const partial = await call(await token(w, [w.p1.id]), 'list_sigma_rules', {});
    expect(titles(partial.data.rules)).toEqual(['Rule P1']);
    expect(partial.data.total).toBe(1);
    const full = await call(await token(w, all(w)), 'list_sigma_rules', { projectId: w.p1.id });
    expect(titles(full.data.rules)).toEqual(['Rule P1', 'Rule org-wide']);
  });

  it('get_sigma_rule: other project and org-wide (partial) hidden, org-wide visible with full reach', async () => {
    const w = await world();
    const h = await token(w, [w.p1.id]);
    const unknown = await call(h, 'get_sigma_rule', { ruleId: '00000000-0000-4000-8000-0000000000aa' });
    for (const id of [w.ids.rP2, w.ids.rOrg]) {
      const res = await call(h, 'get_sigma_rule', { ruleId: id });
      expect(res.isError).toBe(true);
      expect(res.text).toBe(unknown.text);
    }
    expect((await call(h, 'get_sigma_rule', { ruleId: w.ids.rP1 })).isError).toBe(false);
    const full = await call(await token(w, all(w)), 'get_sigma_rule', { ruleId: w.ids.rOrg });
    expect(full.isError).toBe(false);
    expect(full.data.rule.yaml).toContain('selection');
  });

  it('get_sigma_rule: matches only from projects in the context', async () => {
    const w = await world();
    const partial = await call(await token(w, [w.p1.id]), 'get_sigma_rule', { ruleId: w.ids.rP1, matches: 20 });
    expect(partial.data.matches.map((m: { ruleTitle: string }) => m.ruleTitle)).toEqual(['det-p1']);
    const none = await call(await token(w, [w.p1.id]), 'get_sigma_rule', { ruleId: w.ids.rP1, matches: 0 });
    expect(none.data.matches).toEqual([]);
  });

  it('never outputs webhook URLs or email addresses', async () => {
    const w = await world();
    const h = await token(w, all(w));
    const outputs = [
      await call(h, 'list_sigma_rules', { projectId: w.p1.id }),
      await call(h, 'get_sigma_rule', { ruleId: w.ids.rOrg }),
      await call(h, 'get_sigma_rule', { ruleId: w.ids.rP1 }),
      await call(h, 'get_incident', { incidentId: w.ids.incP1 }),
      await call(h, 'list_incidents', {}),
      await call(h, 'list_detection_packs', {}),
    ];
    for (const out of outputs) {
      expect(out.isError).toBe(false);
      for (const bad of [WEBHOOK, 'hooks.example.com', 'secret-recipient', '@example.com', 'webhookUrl', 'emailRecipients']) {
        expect(out.text).not.toContain(bad);
      }
    }
  });

  it('list_detection_packs: refused for partial reach, allowed for full reach', async () => {
    const w = await world();
    const refused = await call(await token(w, [w.p1.id]), 'list_detection_packs', {});
    expect(refused.isError).toBe(true);
    const ok = await call(await token(w, all(w)), 'list_detection_packs', {});
    expect(ok.isError).toBe(false);
    expect(ok.data.packs.length).toBeGreaterThan(0);
    expect(ok.data.packs[0]).toHaveProperty('enabled');
    expect(ok.data.packs[0]).not.toHaveProperty('rules');
  });

  it('an organization it does not reach is not accessible', async () => {
    const w = await world();
    const other = await createTestOrganization({ ownerId: w.bob.id });
    const h = await token(w, [w.p1.id]);
    expect((await call(h, 'list_incidents', { organizationId: other.id })).isError).toBe(true);
    expect((await call(h, 'list_detection_packs', { organizationId: other.id })).isError).toBe(true);
  });
});
