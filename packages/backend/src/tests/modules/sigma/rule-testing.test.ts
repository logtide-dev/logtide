import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MAX_RULE_SAMPLES, MAX_RULE_VERSIONS } from '@logtide/shared';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { build } from '../../../server.js';
import { SigmaSyncService } from '../../../modules/sigma/sync-service.js';
import { recordVersion, listVersions } from '../../../modules/sigma/rule-versions.js';
import { listSyncEntries, listSyncRuns } from '../../../modules/sigma/sync-results.js';
import { recheckRuleBatch } from '../../../modules/sigma/support-recheck.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import { createTestContext, createTestProject, createTestSigmaRule, createTestUser } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

const upstream = vi.hoisted(() => ({ commit: 'c1', yaml: '' }));
vi.mock('../../../modules/sigma/github-client.js', async (orig) => ({
  ...((await orig()) as object),
  sigmahqClient: { getLatestCommit: vi.fn(async () => upstream.commit), fetchRule: vi.fn(async () => upstream.yaml) },
}));

const yamlFor = (word: string, extra = '') => `title: Finds ${word}
id: 7a000000-0000-4000-8000-0000000000aa
level: high
logsource: {}
detection:
    selection:
        message|contains: '${word}'
    condition: selection
${extra}`;

let app: FastifyInstance;
beforeAll(async () => {
  app = await build({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  upstream.commit = 'c1';
  upstream.yaml = yamlFor('needle');
});

async function setup() {
  const ctx = await createTestContext();
  const orgId = ctx.organization.id;
  const headers = { authorization: `Bearer ${(await createTestSession(ctx.user.id)).token}` };
  const api = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body: Record<string, unknown> = {}) =>
    app.inject(
      method === 'GET' || method === 'DELETE'
        ? { method, url: `/api/v1/sigma/${path}?organizationId=${orgId}`, headers }
        : { method, url: `/api/v1/sigma/${path}`, headers, payload: { organizationId: orgId, ...body } }
    );
  const imported = async (word = 'needle') =>
    (await api('POST', 'import', { yaml: yamlFor(word), state: 'draft' })).json().sigmaRule.id as string;
  return { ...ctx, orgId, projectId: ctx.project.id, api, imported };
}

describe('sample logs', () => {
  it('are tried when added and at every edit, and never block it', async () => {
    const s = await setup();
    const id = await s.imported();
    const hit = await s.api('POST', `rules/${id}/samples`, { log: 'a needle', shouldMatch: true, name: 'hit' });
    expect(hit.statusCode).toBe(201);
    expect(hit.json().sample).toMatchObject({ log: { message: 'a needle' }, lastMatched: true, passed: true });
    const miss = await s.api('POST', `rules/${id}/samples`, { log: { msg: 'hay', user: 'bob' }, shouldMatch: false });
    expect(miss.json().sample).toMatchObject({ log: { message: 'hay', metadata: { user: 'bob' } }, passed: true });

    const edit = await s.api('PATCH', `rules/${id}`, { yaml: yamlFor('hay') });
    expect(edit.statusCode).toBe(200);
    expect(edit.json().samples).toEqual({ total: 2, failing: 2 });
    const { samples } = (await s.api('GET', `rules/${id}/samples`)).json();
    expect(samples.map((x: any) => x.passed)).toEqual([false, false]);
    expect((await s.api('GET', `rules/${id}`)).json().rule.samples).toEqual({ total: 2, failing: 2 });
  });

  it('can be tried on text that is not saved, without storing the outcome', async () => {
    const s = await setup();
    const id = await s.imported();
    await s.api('POST', `rules/${id}/samples`, { log: 'a needle', shouldMatch: true });
    const run = await s.api('POST', `rules/${id}/samples/run`, { yaml: yamlFor('hay') });
    expect(run.json().samples[0]).toMatchObject({ lastMatched: false, passed: false });
    expect((await s.api('GET', `rules/${id}/samples`)).json().samples[0].passed).toBe(true);

    const before = await s.api('POST', 'samples/try', {
      yaml: yamlFor('needle'), samples: [{ log: 'a needle' }, { log: { message: 'hay' } }],
    });
    expect(before.json().results.map((r: any) => r.matched)).toEqual([true, false]);
    const hq = await s.api('POST', 'samples/try', { sigmahqPath: 'rules/linux/x.yml', samples: [{ log: 'a needle' }] });
    expect(hq.json().results[0]).toMatchObject({ matched: true, matchedFields: { message: 'a needle' } });
    expect((await s.api('POST', 'samples/try', { sigmahqPath: 'https://evil.example/x.yml', samples: [{ log: 'x' }] })).statusCode).toBe(400);
  });

  it('an exception of the rule keeps a log out', async () => {
    const s = await setup();
    const id = await s.imported();
    await s.api('POST', `rules/${id}/samples`, { log: { message: 'needle', service: 'scanner' }, shouldMatch: false });
    expect((await s.api('GET', `rules/${id}/samples`)).json().samples[0].passed).toBe(false);
    await s.api('POST', `rules/${id}/exceptions`, {
      conditions: [{ field: 'service', operator: 'equals', values: ['scanner'] }],
    });
    expect((await s.api('GET', `rules/${id}/samples`)).json().samples[0].passed).toBe(true);
  });

  it('are masked before they are saved, and not saved when masking fails', async () => {
    const s = await setup();
    const id = await s.imported();
    const mask = vi.spyOn(piiMaskingService, 'maskLogBatch').mockImplementation(async (logs) => {
      logs[0].message = logs[0].message.replace('mario@example.com', '[EMAIL]');
      return [];
    });
    const res = await s.api('POST', `rules/${id}/samples`, { log: 'needle mario@example.com', shouldMatch: true });
    expect(res.json().sample.log.message).toBe('needle [EMAIL]');
    mask.mockResolvedValue([0]);
    expect((await s.api('POST', `rules/${id}/samples`, { log: 'needle luigi@example.com', shouldMatch: true })).statusCode).toBe(400);
    mask.mockRestore();
    const stored = await db.selectFrom('sigma_rule_samples').select('log').where('organization_id', '=', s.orgId).execute();
    expect(JSON.stringify(stored)).not.toMatch(/mario|luigi/);
  });

  it('can be taken from a stored log, only of a project of the organization', async () => {
    const s = await setup();
    const other = await setup();
    const id = await s.imported();
    const write = async (projectId: string) =>
      (await reservoir.ingestReturning([
        { time: new Date(), projectId, service: 'web', level: 'error', message: 'a needle', metadata: { a: 1 } },
      ])).rows[0].id;
    const res = await s.api('POST', `rules/${id}/samples`, {
      logId: await write(s.projectId), projectId: s.projectId, shouldMatch: true,
    });
    expect(res.json().sample).toMatchObject({ projectId: s.projectId, log: { service: 'web', metadata: { a: 1 } }, passed: true });
    const foreign = await s.api('POST', `rules/${id}/samples`, {
      logId: await write(other.projectId), projectId: other.projectId, shouldMatch: true,
    });
    expect(foreign.statusCode).toBe(404);
  });

  it(`stop at ${MAX_RULE_SAMPLES}, also with requests at once, and refuse nonsense`, async () => {
    const s = await setup();
    const id = await s.imported();
    await db
      .insertInto('sigma_rule_samples')
      .values(Array.from({ length: MAX_RULE_SAMPLES - 1 }, () => ({
        organization_id: s.orgId, sigma_rule_id: id, project_id: null, name: null,
        log: JSON.stringify({ message: 'x' }), should_match: false, created_by: null,
      })))
      .execute();
    const add = () => s.api('POST', `rules/${id}/samples`, { log: 'needle', shouldMatch: true });
    const codes = (await Promise.all([add(), add(), add()])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, 409, 409]);

    const bad = (log: unknown) => s.api('POST', `rules/${id}/samples`, { log, shouldMatch: true });
    expect((await bad('x'.repeat(70 * 1024))).statusCode).toBe(400);
    expect((await bad({})).statusCode).toBe(400);
    expect((await bad('{"a":'.repeat(2000) + '1' + '}'.repeat(2000))).statusCode).toBe(400);
    expect((await s.api('POST', `rules/${id}/samples`, { shouldMatch: true })).statusCode).toBe(400);
  });

  it('are tried at every synchronization and reported there', async () => {
    const s = await setup();
    const sync = () =>
      new SigmaSyncService().syncFromSigmaHQ({
        organizationId: s.orgId, selection: { rules: ['rules/linux/a.yml'] }, autoCreateAlerts: false,
      });
    await sync();
    const { id } = await db.selectFrom('sigma_rules').select('id').where('organization_id', '=', s.orgId).executeTakeFirstOrThrow();
    await s.api('POST', `rules/${id}/samples`, { log: 'a needle', shouldMatch: true });
    upstream.commit = 'c2';
    upstream.yaml = yamlFor('hay');
    expect((await sync()).imported).toBe(1);
    const [run] = await listSyncRuns(s.orgId);
    const { entries } = await listSyncEntries({ organizationId: s.orgId, runId: run.id, status: 'warning', limit: 10, offset: 0 });
    expect(entries[0].message).toBe('1 of 1 sample logs no longer behave as expected');
  });

  it('belong to the organization; members read, admins write', async () => {
    const s = await setup();
    const other = await setup();
    const id = await s.imported();
    const { sample } = (await s.api('POST', `rules/${id}/samples`, { log: 'needle', shouldMatch: true })).json();
    expect((await other.api('GET', `rules/${id}/samples`)).statusCode).toBe(404);
    expect((await other.api('POST', `rules/${id}/samples`, { log: 'x', shouldMatch: true })).statusCode).toBe(404);
    expect((await other.api('PATCH', `rules/${id}/samples/${sample.id}`, { shouldMatch: false })).statusCode).toBe(404);
    expect((await other.api('DELETE', `rules/${id}/samples/${sample.id}`)).statusCode).toBe(404);

    const user = await createTestUser({ email: `m-${crypto.randomUUID()}@example.com` });
    await db.insertInto('organization_members').values({ organization_id: s.orgId, user_id: user.id, role: 'member' }).execute();
    const headers = { authorization: `Bearer ${(await createTestSession(user.id)).token}` };
    const url = `/api/v1/sigma/rules/${id}/samples`;
    expect((await app.inject({ method: 'GET', url: `${url}?organizationId=${s.orgId}`, headers })).statusCode).toBe(200);
    const write = await app.inject({ method: 'POST', url, headers, payload: { organizationId: s.orgId, log: 'x', shouldMatch: true } });
    expect(write.statusCode).toBe(403);

    expect((await s.api('PATCH', `rules/${id}/samples/${sample.id}`, { shouldMatch: false })).json().sample.passed).toBe(false);
    expect((await s.api('DELETE', `rules/${id}/samples/${sample.id}`)).statusCode).toBe(204);
  });
});

describe('versions', () => {
  it('keep author, date and both texts, and can be restored', async () => {
    const s = await setup();
    const id = await s.imported('one');
    await s.api('PATCH', `rules/${id}`, { yaml: yamlFor('two') });
    await s.api('PATCH', `rules/${id}`, { yaml: yamlFor('two') });
    await s.api('PATCH', `rules/${id}`, { yaml: yamlFor('three') });
    const list = async () => (await s.api('GET', `rules/${id}/versions`)).json().versions;
    expect((await list()).map((v: any) => [v.version, v.origin, v.current])).toEqual([
      [3, 'edited', true], [2, 'edited', false], [1, 'created', false],
    ]);
    expect((await list())[0].author).toMatchObject({ id: s.user.id, name: s.user.name });
    const { version } = (await s.api('GET', `rules/${id}/versions/2`)).json();
    expect(version).toMatchObject({ yaml: yamlFor('two'), previousYaml: yamlFor('one') });

    const restored = await s.api('POST', `rules/${id}/versions/1/restore`);
    expect(restored.json().rule).toMatchObject({ title: 'Finds one', yaml: yamlFor('one'), state: 'draft' });
    expect((await list())[0]).toMatchObject({ version: 4, origin: 'restored', restoredFrom: 1, current: true });
    expect((await s.api('POST', `rules/${id}/versions/9/restore`)).statusCode).toBe(404);
  });

  it('the first change of an older rule keeps what it found', async () => {
    const s = await setup();
    const rule = await createTestSigmaRule({ organizationId: s.orgId, title: 'Old one' });
    expect((await s.api('GET', `rules/${rule.id}/versions`)).json().versions).toEqual([]);
    await s.api('PATCH', `rules/${rule.id}`, { yaml: yamlFor('new') });
    const { version } = (await s.api('GET', `rules/${rule.id}/versions/2`)).json();
    expect(version.previousYaml).toContain('title: Old one');
    expect((await listVersions(rule.id, s.orgId))[1]).toMatchObject({ version: 1, origin: 'before', author: null });
  });

  it('what the engine upgrade rewrites can be read back', async () => {
    const s = await setup();
    const raw = `title: Old regex\nlogsource: {}\ndetection:\n    selection:\n        message|re: 'Fail.*'\n    condition: selection\n`;
    const rule = await createTestSigmaRule({
      organizationId: s.orgId, logsource: {}, detection: { selection: { 'message|re': 'Fail.*' }, condition: 'selection' },
    });
    await db.updateTable('sigma_rules').set({ raw_yaml: raw, support_version: null }).where('id', '=', rule.id).execute();
    while ((await recheckRuleBatch()) > 0);
    const versions = await listVersions(rule.id, s.orgId);
    expect(versions.map((v) => v.origin)).toEqual(['upgrade', 'before']);
    expect((await s.api('GET', `rules/${rule.id}/versions/1`)).json().version.yaml).toBe(raw);
  });

  it(`only the last ${MAX_RULE_VERSIONS} stay, and numbers never start again`, async () => {
    const s = await setup();
    const id = await s.imported();
    for (let i = 0; i < MAX_RULE_VERSIONS + 5; i++) {
      await db.transaction().execute((trx) =>
        recordVersion(trx, { organizationId: s.orgId, ruleId: id, yaml: `v${i}`, origin: 'edited', userId: null })
      );
    }
    const versions = await listVersions(id, s.orgId);
    expect(versions).toHaveLength(MAX_RULE_VERSIONS);
    expect(versions[0].version).toBe(MAX_RULE_VERSIONS + 6);
    expect(versions.at(-1)!.version).toBe(7);
  });

  it('of a synced rule are recorded but not restored, and stay in the organization', async () => {
    const s = await setup();
    const other = await setup();
    const sync = () =>
      new SigmaSyncService().syncFromSigmaHQ({
        organizationId: s.orgId, selection: { rules: ['rules/linux/a.yml'] }, autoCreateAlerts: false,
      });
    await sync();
    upstream.commit = 'c2';
    await sync(); // same text: no version
    upstream.commit = 'c3';
    upstream.yaml = yamlFor('hay');
    await sync();
    const { id } = await db.selectFrom('sigma_rules').select('id').where('organization_id', '=', s.orgId).executeTakeFirstOrThrow();
    expect((await listVersions(id, s.orgId)).map((v) => [v.origin, v.sourceCommit])).toEqual([['synced', 'c3'], ['created', 'c1']]);
    expect((await s.api('POST', `rules/${id}/versions/1/restore`)).statusCode).toBe(409);
    expect((await other.api('GET', `rules/${id}/versions`)).statusCode).toBe(404);
    expect((await other.api('GET', `rules/${id}/versions/1`)).statusCode).toBe(404);
  });
});

describe('preview before import', () => {
  it('runs a rule that is not saved on the last 30 days', async () => {
    const s = await setup();
    const other = await createTestProject({ organizationId: s.orgId, userId: s.user.id });
    const days = (n: number) => new Date(Date.now() - n * 86_400_000);
    await reservoir.ingest([
      { time: days(0.1), projectId: s.projectId, service: 'web', level: 'error', message: 'a needle', metadata: { client_ip: '203.0.113.9' } },
      { time: days(12), projectId: s.projectId, service: 'web', level: 'error', message: 'an old needle' },
      { time: days(29), projectId: other.id, service: 'web', level: 'error', message: 'a needle elsewhere' },
      { time: days(40), projectId: s.projectId, service: 'web', level: 'error', message: 'a needle too old' },
    ]);
    const all = await s.api('POST', 'preview', { yaml: yamlFor('needle'), range: '30d' });
    expect(all.json()).toMatchObject({ matches: 3, scanned: 3, truncated: false });
    expect(all.json().scannedFrom).toBe(all.json().from);
    // Enough to turn the sample into an exception.
    expect(all.json().samples[0]).toMatchObject({
      matchedFields: { message: 'a needle' }, entities: expect.arrayContaining([{ type: 'ip', value: '203.0.113.9' }]),
    });
    const one = await s.api('POST', 'preview', { sigmahqPath: 'rules/linux/a.yml', projectId: s.projectId, range: '30d' });
    expect(one.json().matches).toBe(2);

    const foreign = await setup();
    expect((await s.api('POST', 'preview', { yaml: yamlFor('x'), projectId: foreign.projectId, range: '24h' })).statusCode).toBe(404);
    expect((await s.api('POST', 'preview', { range: '24h' })).statusCode).toBe(400);
  });
});
