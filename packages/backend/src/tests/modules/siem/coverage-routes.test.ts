import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { sigmahqClient } from '../../../modules/sigma/github-client.js';
import { siemRoutes } from '../../../modules/siem/routes.js';
import { createTestContext } from '../../helpers/factories.js';

type Context = Awaited<ReturnType<typeof createTestContext>>;

async function session(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + 3_600_000) })
    .execute();
  return token;
}

async function rule(
  ctx: Context,
  techniques: string[],
  over: { state?: 'draft' | 'test' | 'production' | 'off'; category?: string; projectId?: string | null } = {}
) {
  return db
    .insertInto('sigma_rules')
    .values({
      organization_id: ctx.organization.id,
      project_id: over.projectId ?? null,
      title: `Rule ${techniques.join(' ')}`,
      logsource: { product: 'linux' },
      detection: { selection: { message: 'x' }, condition: 'selection' },
      level: 'high',
      status: 'stable',
      state: over.state ?? 'production',
      category: (over.category ?? 'security') as 'security',
      mitre_techniques: techniques,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}

async function canMatch(ctx: Context, ruleId: string, projectId = ctx.project.id) {
  await db
    .insertInto('sigma_rule_readiness')
    .values({ sigma_rule_id: ruleId, project_id: projectId, organization_id: ctx.organization.id, state: 'can_match' })
    .execute();
}

async function detection(ctx: Context, ruleId: string, techniques: string[], time = new Date()) {
  await db
    .insertInto('detection_events')
    .values({
      time,
      organization_id: ctx.organization.id,
      project_id: ctx.project.id,
      sigma_rule_id: ruleId,
      log_id: crypto.randomUUID(),
      severity: 'high',
      rule_title: 'Rule',
      service: 'api',
      log_level: 'error',
      log_message: 'message',
      mitre_techniques: techniques,
      category: 'security',
    })
    .execute();
}

describe('ATT&CK coverage routes', () => {
  let app: FastifyInstance;
  let mine: Context;
  let theirs: Context;
  let token: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(siemRoutes);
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

  const get = (url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  const coverage = async (query = '') =>
    (await get(`/api/v1/siem/coverage?organizationId=${mine.organization.id}${query}`)).json();
  const technique = (body: any, id: string) =>
    body.techniques.flatMap((t: any) => [t, ...t.subtechniques]).find((t: any) => t.id === id);

  it('computes the state from rules, "can it match" and detections of this organization only', async () => {
    const covered = await rule(mine, ['T1190']);
    await canMatch(mine, covered.id);
    await rule(mine, ['T1133'], { state: 'off' });
    const inTest = await rule(mine, ['T1110'], { state: 'test' });
    await canMatch(mine, inTest.id);
    await detection(mine, covered.id, ['T1190']);

    const foreign = await rule(theirs, ['T1078', 'T1190']);
    await canMatch(theirs, foreign.id);
    await detection(theirs, foreign.id, ['T1078', 'T1190']);

    const body = await coverage();
    expect(technique(body, 'T1190')).toMatchObject({ state: 'covered', ruleCount: 1, detections: 1 });
    expect(technique(body, 'T1133')).toMatchObject({ state: 'available' });
    expect(technique(body, 'T1110')).toMatchObject({ state: 'limited', reasons: ['test_only'] });
    expect(technique(body, 'T1078')).toMatchObject({ state: 'not_covered', ruleCount: 0, detections: 0 });
    expect(body.rules.map((r: any) => r.id)).not.toContain(foreign.id);
    expect(body.summary.covered).toBe(1);
  });

  it('uses the readiness of the chosen project', async () => {
    const second = await db
      .insertInto('projects')
      .values({
        organization_id: mine.organization.id,
        user_id: mine.user.id,
        name: 'Second',
        slug: `second-${Date.now()}`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const orgWide = await rule(mine, ['T1190']);
    await canMatch(mine, orgWide.id);
    await rule(mine, ['T1133'], { projectId: mine.project.id });

    expect(technique(await coverage(), 'T1190').state).toBe('covered');
    const body = await coverage(`&projectId=${second.id}`);
    expect(technique(body, 'T1190').state).toBe('limited');
    expect(technique(body, 'T1133').state).toBe('not_covered');
  });

  const secondProject = async () =>
    db
      .insertInto('projects')
      .values({
        organization_id: mine.organization.id,
        user_id: mine.user.id,
        name: 'Other',
        slug: `other-${crypto.randomUUID()}`,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  const deleteProject = (id: string) =>
    db
      .updateTable('projects')
      .set({ deleted_at: new Date() })
      .where('id', '=', id)
      .where('organization_id', '=', mine.organization.id)
      .execute();

  it('forgets what was seen in a deleted project', async () => {
    const second = await secondProject();
    const orgWide = await rule(mine, ['T1190']);
    await canMatch(mine, orgWide.id, second.id);
    const ofSecond = await rule(mine, ['T1133'], { projectId: second.id });
    await canMatch(mine, ofSecond.id, second.id);
    expect(technique(await coverage(), 'T1190').state).toBe('covered');

    await deleteProject(second.id);

    const body = await coverage();
    expect(technique(body, 'T1190')).toMatchObject({ state: 'limited', reasons: ['readiness_unknown'] });
    expect(technique(body, 'T1133').state).toBe('not_covered');
    expect(body.rules.map((r: any) => r.id)).not.toContain(ofSecond.id);
  });

  it('says in how many projects a rule can match', async () => {
    const second = await secondProject();
    const r = await rule(mine, ['T1190']);
    await canMatch(mine, r.id);
    await db
      .insertInto('sigma_rule_readiness')
      .values({ sigma_rule_id: r.id, project_id: second.id, organization_id: mine.organization.id, state: 'no_logs' })
      .execute();

    expect((await coverage()).rules[0]).toMatchObject({ readiness: 'can_match', matchingProjects: 1, projects: 2 });
  });

  it('shows exceptions, and does not call covered what they silence completely', async () => {
    const narrow = await rule(mine, ['T1190']);
    const all = await rule(mine, ['T1133']);
    const temporary = await rule(mine, ['T1078']);
    for (const r of [narrow, all, temporary]) await canMatch(mine, r.id);
    const except = (ruleId: string, conditions: unknown[], expiresAt: Date | null, hits: number) =>
      db
        .insertInto('sigma_rule_exceptions')
        .values({
          organization_id: mine.organization.id,
          sigma_rule_id: ruleId,
          conditions: JSON.stringify(conditions),
          expires_at: expiresAt,
          hit_count: String(hits),
          created_by: mine.user.id,
        })
        .execute();
    const everyLevel = [{ field: 'level', operator: 'in', values: ['debug', 'info', 'warn', 'error', 'critical'] }];
    await except(narrow.id, [{ field: 'service', operator: 'equals', values: ['ci'] }], null, 7);
    await except(narrow.id, [{ field: 'service', operator: 'equals', values: ['old'] }], new Date(Date.now() - 1000), 100);
    await except(all.id, everyLevel, null, 3);
    await except(temporary.id, everyLevel, new Date(Date.now() + 3_600_000), 0);

    const body = await coverage();
    const info = (id: string) => body.rules.find((r: any) => r.id === id);
    expect(info(narrow.id)).toMatchObject({ activeExceptions: 1, suppressed: 7, muted: false });
    expect(info(all.id)).toMatchObject({ activeExceptions: 1, suppressed: 3, muted: true });
    expect(technique(body, 'T1190').state).toBe('covered');
    expect(technique(body, 'T1133')).toMatchObject({ state: 'limited', reasons: ['excepted'] });
    expect(technique(body, 'T1078').state).toBe('covered');
  });

  it('ignores rules that are not security rules and keeps to the window', async () => {
    const reliability = await rule(mine, ['T1499'], { category: 'reliability' });
    await canMatch(mine, reliability.id);
    const old = await rule(mine, ['T1190']);
    await detection(mine, old.id, ['T1190'], new Date(Date.now() - 3 * 86_400_000));

    const body = await coverage('&timeRange=24h');
    expect(technique(body, 'T1499').state).toBe('not_covered');
    expect(technique(body, 'T1190').detections).toBe(0);
    expect(technique(await coverage('&timeRange=7d'), 'T1190').detections).toBe(1);
  });

  it('refuses another organization and a project of another organization', async () => {
    const other = await get(`/api/v1/siem/coverage?organizationId=${theirs.organization.id}`);
    expect(other.statusCode).toBe(403);
    const otherLayer = await get(`/api/v1/siem/coverage/navigator?organizationId=${theirs.organization.id}`);
    expect(otherLayer.statusCode).toBe(403);
    const project = await get(
      `/api/v1/siem/coverage?organizationId=${mine.organization.id}&projectId=${theirs.project.id}`
    );
    expect(project.statusCode).toBe(404);
  });

  const putScope = (organizationId: string, excludedPlatforms: string[], includePreAttack = false, as = token) =>
    app.inject({
      method: 'PUT',
      url: '/api/v1/siem/coverage/scope',
      headers: { authorization: `Bearer ${as}` },
      payload: { organizationId, excludedPlatforms, includePreAttack },
    });

  it('rejects half a window and an unknown platform', async () => {
    const base = `/api/v1/siem/coverage?organizationId=${mine.organization.id}`;
    expect((await get(`${base}&from=2026-01-01T00:00:00Z`)).statusCode).toBe(400);
    expect((await putScope(mine.organization.id, ['Amiga'])).statusCode).toBe(400);
  });

  it('counts what the organization says it has, and keeps that to its admins', async () => {
    const before = (await coverage()).summary.total;
    expect((await putScope(mine.organization.id, ['Windows', 'macOS'])).statusCode).toBe(204);
    const narrowed = await coverage();
    expect(narrowed.summary.total).toBeLessThan(before);
    expect(narrowed.scope).toEqual({ excludedPlatforms: ['Windows', 'macOS'], includePreAttack: false });

    expect((await putScope(theirs.organization.id, ['Linux'])).statusCode).toBe(403);
    await db
      .updateTable('organization_members')
      .set({ role: 'member' })
      .where('organization_id', '=', mine.organization.id)
      .execute();
    expect((await putScope(mine.organization.id, [])).statusCode).toBe(403);
  });

  it('exports a Navigator layer', async () => {
    await rule(mine, ['T1562.001'], { state: 'off' });
    const response = await get(`/api/v1/siem/coverage/navigator?organizationId=${mine.organization.id}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toContain('attachment');
    expect(response.json().techniques.map((t: any) => t.techniqueID)).toContain('T1685');
  });

  it('lists the detections of a technique, old identifiers and sub-techniques included', async () => {
    const r = await rule(mine, ['T1110.001']);
    await detection(mine, r.id, ['T1110.001']);
    await detection(mine, r.id, ['T1562.001']);
    const foreign = await rule(theirs, ['T1110.001']);
    await detection(theirs, foreign.id, ['T1110.001']);

    const list = async (id: string) =>
      (await get(`/api/v1/siem/detections?organizationId=${mine.organization.id}&technique=${id}`)).json().detections;
    expect(await list('T1110')).toHaveLength(1);
    const translated = await list('T1685');
    expect(translated).toHaveLength(1);
    expect(translated[0].mitreTechniques).toEqual(['T1685']);
  });

  it('serves the dashboard over a window chosen by hand, with the rules in use', async () => {
    const r = await rule(mine, ['T1190']);
    await rule(theirs, ['T1190']);
    await detection(mine, r.id, ['T1190'], new Date(Date.now() - 45 * 86_400_000));
    const from = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const to = new Date(Date.now() - 40 * 86_400_000).toISOString();

    const chosen = (
      await get(`/api/v1/siem/dashboard?organizationId=${mine.organization.id}&from=${from}&to=${to}`)
    ).json();
    expect(chosen).toMatchObject({ totalDetections: 1, enabledRules: 1 });
    const week = (await get(`/api/v1/siem/dashboard?organizationId=${mine.organization.id}&timeRange=7d`)).json();
    expect(week.totalDetections).toBe(0);
  });

  it('lists the SigmaHQ rules of a technique, marking only those the organization has', async () => {
    const url = (organizationId: string, technique = 'T1059') =>
      `/api/v1/siem/coverage/sigmahq?organizationId=${organizationId}&technique=${technique}`;
    const get = (path: string, auth = token) =>
      app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${auth}` } });
    // A catalog of its own: what the database or GitHub hold must not decide this.
    const entry = (name: string, ...tags: string[]) => ({ path: `rules/linux/${name}.yml`, title: name, level: 'high', tags });
    const listAll = vi.spyOn(sigmahqClient, 'listAll').mockResolvedValue({
      release: 'r2026-01-01',
      importable: true,
      rules: [entry('a', 'attack.t1059'), entry('b', 'attack.t1059'), entry('c', 'attack.t1059.001'), entry('d', 'attack.t1110')],
    });

    const first = (await get(url(mine.organization.id))).json();
    expect(first.rules.map((r: { title: string }) => r.title)).toEqual(['a', 'b', 'c']);
    expect(first.rules.every((r: { imported: boolean }) => !r.imported)).toBe(true);
    const [a, b] = first.rules;
    for (const [ctx, path] of [[mine, a.path], [theirs, b.path]] as const) {
      const row = await rule(ctx, ['T1059']);
      await db.updateTable('sigma_rules').set({ sigmahq_path: path }).where('id', '=', row.id).execute();
    }
    const after = (await get(url(mine.organization.id))).json();
    expect(after.rules.filter((r: { imported: boolean }) => r.imported).map((r: { path: string }) => r.path)).toEqual([a.path]);
    // Sub-techniques count for their parent.
    const sub = (await get(url(mine.organization.id, 'T1059.001'))).json();
    expect(sub.rules.map((r: { title: string }) => r.title)).toEqual(['c']);

    expect((await get(url(theirs.organization.id))).statusCode).toBe(403);
    expect((await get(url(mine.organization.id, 'nope'))).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: url(mine.organization.id) })).statusCode).toBe(401);
    listAll.mockResolvedValue({ release: 'r2026-01-01', importable: false, rules: [] });
    const unloaded = await get(url(mine.organization.id));
    expect(unloaded.statusCode).toBe(503);
    expect(unloaded.json().error).toContain('could not be loaded');
    listAll.mockRestore();
  });
});
