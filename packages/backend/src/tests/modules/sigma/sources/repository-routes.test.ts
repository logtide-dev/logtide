import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.LOGTIDE_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
});

import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { capabilities } from '../../../../capabilities/facade.js';
import { config } from '../../../../config/index.js';
import { db } from '../../../../database/index.js';
import { build } from '../../../../server.js';
import { credentialsFor } from '../../../../modules/sigma/sources/credentials.js';
import { SourceError } from '../../../../modules/sigma/sources/errors.js';
import { readRuleFiles } from '../../../../modules/sigma/sources/rule-files.js';
import { repositoryService } from '../../../../modules/sigma/sources/repository-service.js';
import { SigmaDetectionEngine } from '../../../../modules/sigma/detection-engine.js';
import { notificationChannelsService } from '../../../../modules/notification-channels/service.js';
import { runDueSources } from '../../../../modules/sigma/sources/sync.js';
import { createTestSession } from '../../../helpers/auth.js';
import { createTestContext, createTestProject } from '../../../helpers/factories.js';
import { SigmaParser } from '../../../../modules/sigma/parser.js';
import { createOrgMemberWithSession } from '../../../helpers/roles.js';

const TOKEN = 'ghp_SECRETTOKENthatMustNeverAppear';
const TRACES = [TOKEN, Buffer.from(TOKEN).toString('base64').slice(0, 30), Buffer.from(`x-access-token:${TOKEN}`).toString('base64')];
const RULE = "title: Finds boom\nid: A\nlevel: high\nlogsource:\n  product: linux\ndetection:\n  s:\n    message|contains: boom\n  condition: s\n";

describe('rule repositories API', () => {
  let app: FastifyInstance;
  let orgId: string;
  let owner: Record<string, string>;
  const printed: string[] = [];

  beforeAll(async () => {
    (config as { LOGTIDE_ENCRYPTION_KEY?: string }).LOGTIDE_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(async () => {
    await db.deleteFrom('sigma_repositories').execute();
    await db.deleteFrom('organization_entitlements').execute();
    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    owner = { authorization: `Bearer ${(await createTestSession(ctx.user.id)).token}` };
  });

  const call = async (method: string, url: string, payload?: object, headers = owner) => {
    const inQuery = method === 'GET' || method === 'DELETE';
    const response = await app.inject({
      method: method as 'GET', headers,
      url: `/api/v1/sigma${url}${inQuery ? `${url.includes('?') ? '&' : '?'}organizationId=${orgId}` : ''}`,
      ...(inQuery ? {} : { payload: { organizationId: orgId, ...payload } }),
    });
    printed.push(response.body);
    return { status: response.statusCode, body: response.json() };
  };
  const create = (extra: object = {}, headers = owner) =>
    call('POST', '/repositories', { name: 'Acme rules', url: 'https://github.com/acme/rules.git', token: TOKEN, ...extra }, headers);

  it('connects, shows, changes and removes a repository', async () => {
    const created = await create({ branch: 'main', folder: '/rules/' });
    expect(created.status).toBe(201);
    const { repository } = created.body;
    expect(repository).toMatchObject({
      name: 'Acme rules', url: 'https://github.com/acme/rules.git', branch: 'main', folder: 'rules', enabled: true, updateMode: 'auto',
      initialState: 'test', credentials: { username: null, readable: true }, currentCommit: null, syncing: false, rules: { total: 0, running: 0, removed: 0 },
    });
    expect((await call('GET', '/repositories')).body).toMatchObject({ encryptionAvailable: true, repositories: [{ id: repository.id }] });
    const changed = await call('PATCH', `/repositories/${repository.id}`, { name: 'Renamed', updateMode: 'review', enabled: false });
    expect(changed.body.repository).toMatchObject({ name: 'Renamed', updateMode: 'review', enabled: false, nextCheckAt: null });
    expect((await call('POST', `/repositories/${repository.id}/sync`)).status).toBe(409);
    expect((await call('DELETE', `/repositories/${repository.id}`)).body).toEqual({ success: true, rules: 0 });
    expect((await call('GET', `/repositories/${repository.id}`)).status).toBe(404);
  });

  it('refuses the same repository twice, and one over the limit of the plan', async () => {
    await create();
    expect((await create()).status).toBe(409);
    await db.insertInto('organization_entitlements').values({ organization_id: orgId, capability: 'sigma.repositories.max', enabled: null, limit_value: 2 }).execute();
    capabilities.invalidate(orgId);
    const answers = await Promise.all([1, 2, 3].map((n) => create({ url: `https://github.com/acme/rules${n}.git` })));
    expect(answers.map((a) => a.status).sort()).toEqual([201, 403, 403]);
    expect(answers.find((a) => a.status === 403)!.body.code).toBe('capability.sigma.repositories.max.limit_reached');
  });

  it('is managed by owners and admins, seen by members, unknown to others', async () => {
    const { repository } = (await create()).body;
    const member = await createOrgMemberWithSession(orgId, 'member');
    expect((await call('GET', '/repositories', undefined, member.headers as any)).status).toBe(200);
    for (const [method, url] of [['POST', '/repositories'], ['PATCH', `/repositories/${repository.id}`], ['DELETE', `/repositories/${repository.id}`], ['POST', `/repositories/${repository.id}/sync`], ['PATCH', '/sigmahq'], ['POST', '/sigmahq/sync']]) {
      expect((await call(method, url, { name: 'x', url: 'https://github.com/a/b' }, member.headers as any)).status, `${method} ${url}`).toBe(403);
    }
    const stranger = await createTestContext();
    const headers = { authorization: `Bearer ${(await createTestSession(stranger.user.id)).token}` };
    expect((await call('GET', '/repositories', undefined, headers)).status).toBe(403);
    // Their own organization in the request, our repository in the address.
    const crossed = await app.inject({ method: 'GET', url: `/api/v1/sigma/repositories/${repository.id}?organizationId=${stranger.organization.id}`, headers });
    expect(crossed.statusCode).toBe(404);
    const patched = await app.inject({ method: 'PATCH', url: `/api/v1/sigma/repositories/${repository.id}`, headers, payload: { organizationId: stranger.organization.id, name: 'stolen' } });
    expect(patched.statusCode).toBe(404);
  });

  it('does not send the token to an address it was not entered for', async () => {
    const { repository } = (await create({ username: 'bot' })).body;
    for (const url of ['https://evil.example.com/acme/rules.git', 'https://github.com/acme/other.git']) {
      const moved = await call('PATCH', `/repositories/${repository.id}`, { url });
      expect(moved.status).toBe(400);
      expect(moved.body.error).toMatch(/Enter the token for the new one/);
    }
    const other = await call('PATCH', `/repositories/${repository.id}`, { url: 'https://github.com/acme/other.git', token: `${TOKEN}3` });
    expect(other.body.repository.credentials).toEqual({ username: null, readable: true });
    expect((await call('PATCH', `/repositories/${repository.id}`, { url: 'https://git.example.com/a.git', token: null })).body.repository.credentials).toBeNull();
  });

  it('does not mix the address of one change with the token of another made at once', async () => {
    const { repository } = (await create()).body;
    const saved = () => db.selectFrom('sigma_repositories').selectAll().where('id', '=', repository.id).where('organization_id', '=', orgId).executeTakeFirstOrThrow();
    for (let i = 0; i < 25; i++) {
      await repositoryService.update(orgId, repository.id, { url: 'https://github.com/acme/rules.git', username: 'bot', token: TOKEN });
      await Promise.allSettled([
        repositoryService.update(orgId, repository.id, { url: 'https://evil.example.net/x.git', token: 'dummy' }),
        repositoryService.update(orgId, repository.id, { username: `u${i}` }),
      ]);
      const row = await saved();
      const credentials = credentialsFor(row);
      if (row.url!.includes('evil')) expect(credentials).toMatchObject({ token: 'dummy' });
      else expect(credentials).toMatchObject({ token: TOKEN });
    }
  });

  it('needs the encryption key for a token, and says when the key has changed', async () => {
    const settings = config as { LOGTIDE_ENCRYPTION_KEY?: string };
    const key = settings.LOGTIDE_ENCRYPTION_KEY;
    const { repository } = (await create()).body;
    settings.LOGTIDE_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
    expect((await call('GET', `/repositories/${repository.id}`)).body.repository.credentials).toEqual({ username: null, readable: false });
    settings.LOGTIDE_ENCRYPTION_KEY = undefined;
    const refused = await create({ url: 'https://github.com/acme/private.git' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/LOGTIDE_ENCRYPTION_KEY/);
    expect((await create({ url: 'https://github.com/acme/public.git', token: undefined })).status).toBe(201);
    settings.LOGTIDE_ENCRYPTION_KEY = key;
  });

  it('keeps the rules as custom ones when the repository goes, or deletes them when asked', async () => {
    for (const [rules, left] of [['keep', 1], ['delete', 0]] as const) {
      const { repository } = (await create({ url: `https://github.com/acme/${rules}.git` })).body;
      await runDueSources('git', { reader: async () => ({ commit: 'c1', rules: readRuleFiles([{ path: 'a.yml', content: Buffer.from(RULE) }]) }) });
      const rule = (await call('GET', '/rules?source=repository')).body.rules[0];
      expect(rule).toMatchObject({ source: 'repository', repositoryId: repository.id, repositoryPath: 'a.yml', state: 'test' });
      // The repository would bring it back.
      expect((await call('DELETE', `/rules/${rule.id}`)).status).toBe(409);
      expect((await call('POST', '/rules/bulk', { ids: [rule.id], action: 'delete' })).body).toEqual({ affected: 0, fromRepository: [rule.id] });
      expect((await call('PATCH', `/rules/${rule.id}`, { yaml: RULE })).status).toBe(409);
      expect((await call('DELETE', `/repositories/${repository.id}?rules=${rules}`)).body).toEqual({ success: true, rules: 1 });
      const after = (await call('GET', '/rules')).body.rules;
      expect(after).toHaveLength(left);
      if (left) {
        expect(after[0]).toMatchObject({ id: rule.id, source: 'custom', state: 'test', repositoryId: null });
        expect((await call('DELETE', `/rules/${rule.id}`)).status).toBe(200);
      }
    }
  });

  it('writes the tuning into the rules it leaves behind, so that it can be changed', async () => {
    const { repository } = (await create()).body;
    await runDueSources('git', { reader: async () => ({ commit: 'c1', rules: readRuleFiles([{ path: 'a.yml', content: Buffer.from(RULE) }]) }) });
    const rule = (await call('GET', '/rules?source=repository')).body.rules[0];
    const channel = async (name: string) =>
      (await db.insertInto('notification_channels').values({ organization_id: orgId, name, type: 'email', enabled: true, config: JSON.stringify({ recipients: [`${name}@example.com`] }) } as any).returning('id').executeTakeFirstOrThrow()).id;
    const [old, wanted] = [await channel('old'), await channel('wanted')];
    expect((await call('PUT', `/rules/${rule.id}/override`, { level: 'low', channelIds: [old], notes: 'noisy on fridays', emailRecipients: ['a@example.com'], noticeCooldownSeconds: 1800 })).status).toBe(200);
    await call('DELETE', `/repositories/${repository.id}`);

    const kept = (await call('GET', `/rules/${rule.id}`)).body.rule;
    expect(kept).toMatchObject({ level: 'low', override: null, emailRecipients: ['a@example.com'], editable: true, notices: { cooldownSeconds: 1800 } });
    expect(kept.yaml).toMatch(/^# Notes kept from when it was synchronized:\n# noisy on fridays\n[^]*^level: low$/m);
    const channels = async () => (await notificationChannelsService.getSigmaRuleChannels(rule.id, orgId)).map((c) => c.id);
    expect(await channels()).toEqual([old]);
    expect((await call('PATCH', `/rules/${rule.id}`, { yaml: RULE.replace('level: high', 'level: critical'), channelIds: [wanted], state: 'production' })).status).toBe(200);
    expect(await channels()).toEqual([wanted]);
    expect((await call('PATCH', `/rules/${rule.id}`, { noticeCooldownSeconds: 60 })).status).toBe(200);
    expect((await call('GET', `/rules/${rule.id}`)).body.rule.notices.cooldownSeconds).toBe(60);
    expect((await SigmaDetectionEngine.loadActiveRules(orgId)).find((x) => x.id === rule.id)?.level).toBe('critical');
  });

  it('can always be removed, whatever its rules were tuned to', async () => {
    const { repository } = (await create()).body;
    const json = '{"title": "flow", "id": "F", "level": "high", "logsource": {"product": "linux"}, "detection": {"s": {"m": "x"}, "condition": "s"}}\n';
    const files = { 'a.yml': json, 'b.yml': RULE, 'c.yml': RULE.replace('id: A', 'id: C').replace('boom', 'gone') };
    await runDueSources('git', { reader: async () => ({ commit: 'c1', rules: readRuleFiles(Object.entries(files).map(([path, c]) => ({ path, content: Buffer.from(c) }))) }) });
    const found = (await call('GET', '/rules?source=repository')).body.rules as { id: string; sigmaId: string }[];
    const id = (sigmaId: string) => found.find((x) => x.sigmaId === sigmaId)!.id;
    const [one, two, gone] = await Promise.all([1, 2, 3].map(() => createTestProject({ organizationId: orgId })));
    expect((await call('PUT', `/rules/${id('F')}/override`, { level: 'low' })).status).toBe(200);
    expect((await call('PUT', `/rules/${id('A')}/override`, { projectIds: [one.id, two.id], level: 'medium', noticeCooldownSeconds: 900 })).status).toBe(200);
    expect((await call('PUT', `/rules/${id('C')}/override`, { projectIds: [gone.id] })).status).toBe(200);
    await db.deleteFrom('projects').where('id', '=', gone.id).execute();

    expect((await call('DELETE', `/repositories/${repository.id}`)).body).toEqual({ success: true, rules: 3 });
    const now = async (sigmaId: string) => (await call('GET', `/rules/${id(sigmaId)}`)).body.rule;
    expect(await now('F')).toMatchObject({ level: 'low', override: null });
    expect(SigmaParser.parse((await now('F')).yaml).rule).toMatchObject({ title: 'flow', level: 'low' });
    // It ran nowhere: it does not start to run everywhere.
    expect(await now('C')).toMatchObject({ state: 'off', override: null });
    expect(await now('A')).toMatchObject({
      level: 'medium', override: { level: null, projectIds: [one.id, two.id], noticeCooldownSeconds: null }, notices: { cooldownSeconds: 900 },
    });
    expect((await call('PUT', `/rules/${id('A')}/override`, { level: 'low' })).status).toBe(409);
    expect((await call('PUT', `/rules/${id('A')}/override`, { projectIds: [one.id] })).status).toBe(200);
    expect(await now('A')).toMatchObject({ projectId: one.id, override: null });
  });

  it('shows the changes of a run and takes the decision', async () => {
    const { repository } = (await create({ updateMode: 'review' })).body;
    await runDueSources('git', { reader: async () => ({ commit: 'c1', rules: readRuleFiles([{ path: 'a.yml', content: Buffer.from(RULE) }]) }) });
    const [run] = (await call('GET', `/sync/runs?source=${repository.id}`)).body.runs;
    expect(run).toMatchObject({ state: 'waiting', added: 1 });
    expect((await call('GET', '/sync/runs?source=sigmahq')).body.runs).toEqual([]);
    const { changes, total } = (await call('GET', `/sync/runs/${run.id}/changes?kind=added`)).body;
    expect(total).toBe(1);
    expect((await call('GET', `/sync/runs/${run.id}/changes/${changes[0].id}`)).body.change).toMatchObject({ beforeYaml: null, afterYaml: RULE });
    expect((await call('GET', `/sync/runs/${run.id}/changes/999999999`)).status).toBe(404);
    expect((await call('POST', `/sync/runs/${run.id}/accept`)).status).toBe(202);
    expect((await call('POST', `/sync/runs/${run.id}/dismiss`)).status).toBe(409);
    const stranger = await createTestContext();
    const headers = { authorization: `Bearer ${(await createTestSession(stranger.user.id)).token}` };
    const foreign = await app.inject({ method: 'GET', url: `/api/v1/sigma/sync/runs/${run.id}/changes?organizationId=${stranger.organization.id}`, headers });
    expect(foreign.json()).toEqual({ changes: [], total: 0 });
  });

  it('leaves no trace of the token anywhere', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => { printed.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); })
    );
    try {
      const { repository } = (await create()).body;
      await create({ url: `https://user:${TOKEN}@github.com/acme/rules.git` });
      await create({ url: 'https://github.com/acme/x.git', token: `${TOKEN} with spaces` });
      await create();
      await call('PATCH', `/repositories/${repository.id}`, { token: `${TOKEN}2`, username: 'someone' });
      let used: unknown = null;
      await runDueSources('git', { reader: async (row) => { used = credentialsFor(row); throw Object.assign(new Error(`refused ${TOKEN}`), { data: TOKEN }); } });
      // The test looks for the right thing: the worker does get it.
      expect(used).toEqual({ username: 'someone', token: `${TOKEN}2` });
      await call('POST', `/repositories/${repository.id}/sync`);
      await runDueSources('git', { reader: async () => { throw new SourceError('AUTH'); } });
      await call('GET', '/repositories');
      await call('GET', '/sync/runs');
      // While the token is saved, and the failures with it.
      const tables = await sql<{ name: string }>`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`.execute(db);
      expect(tables.rows.map((t) => t.name)).toContain('audit_log');
      for (const { name } of tables.rows) {
        for (const trace of TRACES) {
          const found = await sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql.table(name)} t WHERE t::text LIKE ${`%${trace}%`}`.execute(db);
          expect(found.rows[0].n, name).toBe(0);
        }
      }
      await call('DELETE', `/repositories/${repository.id}`);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    const everything = printed.join('\n');
    for (const trace of TRACES) expect(everything).not.toContain(trace);
  });
});
