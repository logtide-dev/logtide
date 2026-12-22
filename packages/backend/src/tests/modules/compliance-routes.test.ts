import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { COMPLIANCE_DISCLAIMER } from '@logtide/shared';
import { db } from '../../database/index.js';
import { complianceRoutes } from '../../modules/compliance/routes.js';
import { createTestContext } from '../helpers/factories.js';

type Context = Awaited<ReturnType<typeof createTestContext>>;

async function session(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + 3_600_000) })
    .execute();
  return token;
}

async function rule(ctx: Context, title: string, over: { sigmaId?: string; techniques?: string[] } = {}) {
  return db
    .insertInto('sigma_rules')
    .values({
      organization_id: ctx.organization.id,
      project_id: null,
      sigma_id: over.sigmaId ?? crypto.randomUUID(),
      title,
      logsource: { product: 'linux' },
      detection: { selection: { message: 'x' }, condition: 'selection' },
      level: 'high',
      status: 'stable',
      category: 'security',
      mitre_techniques: over.techniques ?? ['T1110'],
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}

/** A detection with a resolved incident, two hours long. */
async function found(ctx: Context, ruleId: string) {
  const opened = new Date(Date.now() - 3 * 3_600_000);
  const incident = await db
    .insertInto('incidents')
    .values({
      organization_id: ctx.organization.id,
      project_id: ctx.project.id,
      title: 'Incident',
      severity: 'high',
      status: 'resolved',
      created_at: opened,
      resolved_at: new Date(opened.getTime() + 2 * 3_600_000),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db
    .insertInto('detection_events')
    .values({
      time: new Date(),
      organization_id: ctx.organization.id,
      project_id: ctx.project.id,
      sigma_rule_id: ruleId,
      log_id: crypto.randomUUID(),
      severity: 'high',
      rule_title: 'Rule',
      service: 'api',
      log_level: 'error',
      log_message: 'message',
      incident_id: incident.id,
      category: 'security',
    })
    .execute();
}

describe('compliance routes', () => {
  let app: FastifyInstance;
  let mine: Context;
  let theirs: Context;
  let token: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(complianceRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    mine = await createTestContext();
    theirs = await createTestContext();
    token = await session(mine.user.id);
  });

  const headers = () => ({ authorization: `Bearer ${token}` });
  const get = (url: string) => app.inject({ method: 'GET', url, headers: headers() });
  const report = async (framework = 'iso27001') =>
    (await get(`/api/v1/compliance/${framework}?organizationId=${mine.organization.id}`)).json();
  const control = (body: any, id: string) => body.controls.find((c: any) => c.id === id);
  const decide = (tags: unknown[], organizationId = mine.organization.id) =>
    app.inject({
      method: 'PUT',
      url: '/api/v1/compliance/iso27001/tags',
      headers: headers(),
      payload: { organizationId, tags },
    });

  it('proposes tags from techniques, tags pack rules, and counts only confirmed ones', async () => {
    const custom = await rule(mine, 'Custom brute force');
    const pack = await rule(mine, 'Pack brute force', { sigmaId: 'pack-auth-security-failed-login-attempts' });
    await found(mine, custom.id);
    await found(mine, pack.id);

    const before = control(await report(), 'A.8.5');
    expect(before.rules.map((r: any) => [r.title, r.status, r.origin])).toEqual([
      ['Custom brute force', 'proposed', 'technique'],
      ['Pack brute force', 'confirmed', 'pack'],
    ]);
    expect(before).toMatchObject({
      detections: 1,
      incidentsOpen: 0,
      incidentsClosed: 1,
      meanSecondsToClose: 7200,
    });

    expect((await decide([{ ruleId: custom.id, control: 'A.8.5', status: 'confirmed' }])).statusCode).toBe(204);
    expect(control(await report(), 'A.8.5').detections).toBe(2);
  });

  it('remembers a dismissal and accepts a tag added by hand', async () => {
    const r = await rule(mine, 'Brute force');
    await decide([
      { ruleId: r.id, control: 'A.8.5', status: 'dismissed' },
      { ruleId: r.id, control: 'A.8.7', status: 'confirmed' },
    ]);
    const body = await report();
    expect(control(body, 'A.8.5').rules).toEqual([]);
    expect(control(body, 'A.8.7').rules).toMatchObject([{ status: 'confirmed', origin: 'manual' }]);
  });

  it('never shows or changes another organization', async () => {
    const foreign = await rule(theirs, 'Foreign rule');
    await found(theirs, foreign.id);

    expect(JSON.stringify(await report())).not.toContain('Foreign rule');
    expect((await get(`/api/v1/compliance/nis2?organizationId=${theirs.organization.id}`)).statusCode).toBe(403);
    expect(
      (await get(`/api/v1/compliance/nis2/export?organizationId=${theirs.organization.id}`)).statusCode
    ).toBe(403);
    const tag = [{ ruleId: foreign.id, control: 'A.8.5', status: 'confirmed' }];
    expect((await decide(tag)).statusCode).toBe(404);
    expect((await decide(tag, theirs.organization.id)).statusCode).toBe(403);
    const stored = await db
      .selectFrom('sigma_rule_compliance_tags')
      .selectAll()
      .where('organization_id', 'in', [mine.organization.id, theirs.organization.id])
      .where('sigma_rule_id', '=', foreign.id)
      .execute();
    expect(stored).toEqual([]);
  });

  it('lets only owners and admins decide', async () => {
    const r = await rule(mine, 'Rule');
    await db
      .updateTable('organization_members')
      .set({ role: 'member' })
      .where('organization_id', '=', mine.organization.id)
      .execute();
    expect((await decide([{ ruleId: r.id, control: 'A.8.5', status: 'confirmed' }])).statusCode).toBe(403);
  });

  const incidentStatus = (status: 'open' | 'false_positive') =>
    db.updateTable('incidents').set({ status }).where('organization_id', '=', mine.organization.id).execute();

  it('leaves false positives out of the evidence and counts them apart', async () => {
    const r = await rule(mine, 'Brute force', { sigmaId: 'pack-auth-security-failed-login-attempts' });
    await found(mine, r.id);
    await incidentStatus('false_positive');

    expect(control(await report(), 'A.8.5')).toMatchObject({
      detections: 0,
      incidentsOpen: 0,
      incidentsClosed: 0,
      incidentsFalsePositive: 1,
      meanSecondsToClose: null,
    });
  });

  it('never counts what a rule found in test', async () => {
    const r = await rule(mine, 'Brute force', { sigmaId: 'pack-auth-security-failed-login-attempts' });
    await db
      .insertInto('test_detections')
      .values({
        organization_id: mine.organization.id,
        project_id: mine.project.id,
        sigma_rule_id: r.id,
        log_id: crypto.randomUUID(),
        severity: 'high',
        rule_title: 'Brute force',
        service: 'api',
        log_level: 'error',
        log_message: 'message',
      })
      .execute();

    expect(control(await report(), 'A.8.5').detections).toBe(0);
  });

  it('says from when evidence exists, and whose it is', async () => {
    await rule(mine, 'Rule');
    const year = await get(
      `/api/v1/compliance/iso27001?organizationId=${mine.organization.id}&from=${new Date(Date.now() - 365 * 86_400_000).toISOString()}&to=${new Date().toISOString()}`
    );
    const body = year.json();
    const kept = Date.now() - 180 * 86_400_000;
    expect(Math.abs(new Date(body.evidenceFrom).getTime() - kept)).toBeLessThan(60_000);
    expect(body).toMatchObject({ organizationName: mine.organization.name, projectName: null });
    const month = await report();
    expect(month.evidenceFrom).toBe(month.from);

    const csv = (
      await get(
        `/api/v1/compliance/iso27001/export?organizationId=${mine.organization.id}&projectId=${mine.project.id}`
      )
    ).body;
    expect(csv).toContain(`Organization: ${mine.organization.name}`);
    expect(csv).toContain(`Project: ${mine.project.name}`);
    expect(csv).toContain('Evidence from ');
  });

  it('writes the totals of a control once, not on every rule', async () => {
    const first = await rule(mine, 'A first', { sigmaId: 'pack-auth-security-failed-login-attempts' });
    await rule(mine, 'B second', { sigmaId: 'pack-auth-security-brute-force-detection' });
    await found(mine, first.id);

    const lines = (await get(`/api/v1/compliance/iso27001/export?organizationId=${mine.organization.id}`)).body
      .split('\r\n')
      .filter((l) => l.startsWith('"A.8.5"'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"A first","production","confirmed","1","0","1","2.0","0"');
    expect(lines[1]).toContain('"B second","production","confirmed","","","","",""');
  });

  it('writes the disclaimer and neutralizes formulas in the CSV export', async () => {
    await rule(mine, '=HYPERLINK("http://evil.example")');
    const response = await get(`/api/v1/compliance/iso27001/export?organizationId=${mine.organization.id}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/csv');
    expect(response.body.split('\r\n')[0]).toContain(COMPLIANCE_DISCLAIMER);
    expect(response.body).toContain(`"'=HYPERLINK(""http://evil.example"")"`);
    expect(response.body).not.toContain(',"=HYPERLINK');
  });

  it('carries the disclaimer in the report of every framework', async () => {
    for (const framework of ['nis2', 'iso27001', 'gdpr', 'soc2', 'pci-dss']) {
      expect((await report(framework)).disclaimer).toBe(COMPLIANCE_DISCLAIMER);
    }
  });
});
