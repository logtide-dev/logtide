import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../database/index.js';
import { capabilities } from '../../../../capabilities/facade.js';
import { getSyncChange, listSyncChanges, listSyncEntries, listSyncRuns } from '../../../../modules/sigma/sync-results.js';
import { setRuleState } from '../../../../modules/sigma/rule-state.js';
import { Claim, claimNext, claimSource, nextNight, STALE_CLAIM_MS } from '../../../../modules/sigma/sources/claims.js';
import { SourceError, type SourceErrorCode } from '../../../../modules/sigma/sources/errors.js';
import type { SourceReader } from '../../../../modules/sigma/sources/reading.js';
import { repositoryService } from '../../../../modules/sigma/sources/repository-service.js';
import { readRuleFiles } from '../../../../modules/sigma/sources/rule-files.js';
import { decideRun } from '../../../../modules/sigma/sources/runs.js';
import { runDueSources } from '../../../../modules/sigma/sources/sync.js';
import { createTestAlertRule, createTestContext, createTestSigmaRule } from '../../../helpers/factories.js';

const text = (word: string, id: string | null = null, extra = '') =>
  `title: Finds ${word}\n${id ? `id: ${id}\n` : ''}level: high\n${extra}logsource:\n  product: linux\ndetection:\n  selection:\n    message|contains: '${word}'\n  condition: selection\n`;
const many = (n: number, from = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`rules/r${i + from}.yml`, text(`w${i + from}`, `id-${i + from}`)]));

/** A repository made of files, at a commit. */
const at = (commit: string, files: Record<string, string>): SourceReader => async (_row, known) =>
  known.includes(commit)
    ? { commit, rules: null }
    : { commit, rules: readRuleFiles(Object.entries(files).map(([path, content]) => ({ path, content: Buffer.from(content) }))) };
const failing = (code: SourceErrorCode): SourceReader => async () => { throw new SourceError(code); };

describe('synchronization of a source', () => {
  let orgId: string;
  let userId: string;
  let repoId: string;

  beforeEach(async () => {
    await db.deleteFrom('sigma_repositories').execute();
    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    userId = ctx.user.id;
    repoId = (await connect()).id;
  });

  const connect = (extra: object = {}, org = orgId, user = userId) =>
    repositoryService.create(org, user, { name: 'Rules', url: 'https://git.example.com/acme/rules.git', ...extra });
  const sync = async (reader: SourceReader, id = repoId) => {
    await db.updateTable('sigma_repositories').set({ next_check_at: new Date(Date.now() - 1000) }).where('id', '=', id).where('organization_id', 'is not', null).execute();
    return runDueSources('git', { reader });
  };
  const rules = async () =>
    db.selectFrom('sigma_rules').selectAll().where('organization_id', '=', orgId).orderBy('repository_path').orderBy('repository_position').execute();
  const states = async () => Object.fromEntries((await rules()).map((r) => [r.title.replace('Finds ', ''), r.state]));
  const repo = () => repositoryService.get(orgId, repoId);
  const notices = () => db.selectFrom('notifications').selectAll().where('organization_id', '=', orgId).orderBy('created_at').execute();
  const runs = () => listSyncRuns(orgId, repoId);

  it('adds the rules in test, with their origin, and records the changes', async () => {
    expect(await sync(at('c1', { 'a.yml': text('alpha', 'A'), 'b.yml': 'title: [', 'c.yml': text('gamma', 'C').replace('condition: selection', 'condition: selection | count() > 5'), 'compose.yml': 'services: {}' }))).toBe(1);
    const [a, c] = await rules();
    expect(a).toMatchObject({ title: 'Finds alpha', sigma_id: 'A', state: 'test', enabled: false, repository_id: repoId, repository_path: 'a.yml', repository_commit: 'c1' });
    expect(c.state).toBe('off');
    const [run] = await runs();
    expect(run).toMatchObject({ state: 'applied', success: true, commitHash: 'c1', previousCommit: null, added: 2, invalid: 1, unsupported: 1, repositoryId: repoId });
    const { changes, total } = await listSyncChanges({ organizationId: orgId, runId: run.id, limit: 10, offset: 0 });
    expect(total).toBe(3);
    const added = changes.find((x) => x.path === 'a.yml')!;
    expect(added).toMatchObject({ kind: 'added', ruleId: a.id });
    expect(await getSyncChange({ organizationId: orgId, runId: run.id, changeId: added.id })).toMatchObject({ beforeYaml: null, afterYaml: text('alpha', 'A') });
    expect(changes.find((x) => x.kind === 'invalid')).toMatchObject({ path: 'b.yml', message: expect.stringMatching(/not valid YAML/) });
    expect((await listSyncEntries({ organizationId: orgId, runId: run.id, limit: 10, offset: 0 })).entries.map((e) => e.status).sort()).toEqual(['error', 'unsupported']);
    const view = await repo();
    expect(view).toMatchObject({ currentCommit: 'c1', problem: null, syncing: false, waitingRunId: null, rules: { total: 2, running: 1, removed: 0 } });
    expect(new Date(view.nextCheckAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it('does nothing when the commit has not moved, and no run is recorded', async () => {
    await sync(at('c1', { 'a.yml': text('alpha', 'A') }));
    await sync(at('c1', {}));
    await sync(at('c2', { 'a.yml': text('alpha', 'A') }));
    expect(await runs()).toHaveLength(1);
    expect((await repo()).currentCommit).toBe('c2');
    expect(await states()).toEqual({ alpha: 'test' });
  });

  it('keeps state, tuning, channels and exceptions of a rule that changes or moves', async () => {
    await sync(at('c1', { 'a.yml': text('alpha', 'A') }));
    const [before] = await rules();
    await setRuleState([before.id], 'production', { organizationId: orgId, userId });
    await db.insertInto('sigma_rule_overrides').values({ sigma_rule_id: before.id, organization_id: orgId, level: 'low' } as any).execute();
    await db.insertInto('sigma_rule_exceptions').values({ sigma_rule_id: before.id, organization_id: orgId, conditions: JSON.stringify([{ field: 'a', operator: 'equals', values: ['b'] }]), reason: 'known' } as any).execute();

    await sync(at('c2', { 'sub/moved.yml': text('alpha two', 'A') }));
    const after = await rules();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before.id, state: 'production', title: 'Finds alpha two', repository_path: 'sub/moved.yml', repository_commit: 'c2' });
    expect(await db.selectFrom('sigma_rule_overrides').select('level').where('organization_id', '=', orgId).execute()).toEqual([{ level: 'low' }]);
    expect(await db.selectFrom('sigma_rule_exceptions').select('id').where('organization_id', '=', orgId).execute()).toHaveLength(1);
    const versions = await db.selectFrom('sigma_rule_versions').select(['origin', 'source_commit']).where('organization_id', '=', orgId).orderBy('version').execute();
    expect(versions).toEqual([{ origin: 'created', source_commit: 'c1' }, { origin: 'synced', source_commit: 'c2' }]);
  });

  it('swaps the places of the rules of one file', async () => {
    await sync(at('c1', { 'a.yml': `${text('one', 'id-1')}---\n${text('two', 'id-2')}---\n${text('three', 'id-3')}` }));
    const ids = Object.fromEntries((await rules()).map((r) => [r.sigma_id, r.id]));
    await sync(at('c2', { 'a.yml': `${text('three', 'id-3')}---\n${text('two', 'id-2')}` }));
    const now = await rules();
    expect(now.filter((r) => r.repository_position >= 0).map((r) => [r.sigma_id, r.repository_position, r.id])).toEqual([['id-3', 0, ids['id-3']], ['id-2', 1, ids['id-2']]]);
    expect(now.find((r) => r.sigma_id === 'id-1')).toMatchObject({ state: 'off', id: ids['id-1'] });
  });

  it('turns off a rule that is gone, tells the admins, and never deletes it', async () => {
    await sync(at('c1', many(8)));
    const one = (await rules())[0];
    const alert = await createTestAlertRule({ organizationId: orgId, enabled: true });
    await db.updateTable('sigma_rules').set({ alert_rule_id: alert.id }).where('id', '=', one.id).where('organization_id', '=', orgId).execute();
    await setRuleState([one.id], 'production', { organizationId: orgId, userId });
    const { [one.repository_path!]: _gone, ...rest } = many(8);
    await sync(at('c2', rest));
    const gone = (await rules()).find((r) => r.id === one.id)!;
    expect(gone.state).toBe('off');
    expect(gone.source_removed_at).not.toBeNull();
    expect((await db.selectFrom('alert_rules').select('enabled').where('id', '=', alert.id).executeTakeFirstOrThrow()).enabled).toBe(false);
    expect((await repo()).rules).toEqual({ total: 8, running: 7, removed: 1 });
    const [notice] = await notices();
    expect(notice.title).toBe('1 rule was turned off');
    expect(notice.message).toContain(one.title);

    // Back again: the same rule, and nobody turned it on.
    await sync(at('c3', many(8)));
    const back = (await rules()).find((r) => r.id === one.id)!;
    expect(back).toMatchObject({ state: 'off', source_removed_at: null, repository_path: one.repository_path, repository_position: 0 });
    expect(await rules()).toHaveLength(8);
  });

  it('waits for a person before turning off many rules, also when it updates by itself', async () => {
    await sync(at('c1', many(10)));
    await sync(at('c2', {}));
    expect(Object.values(await states())).toEqual(Array(10).fill('test'));
    const view = await repo();
    expect(view.currentCommit).toBe('c1');
    const [run] = await runs();
    expect(run).toMatchObject({ id: view.waitingRunId, state: 'waiting', removed: 10, commitHash: 'c2' });
    expect((await notices()).map((n) => n.title)).toEqual(['Rule changes from "Rules" wait for you']);

    // The same commit asks nothing more; going back to where it was closes the question.
    await sync(at('c2', {}));
    expect(await runs()).toHaveLength(2);
    expect(await notices()).toHaveLength(1);
    await sync(at('c1', many(10)));
    expect((await repo()).waitingRunId).toBeNull();
  });

  it('never takes a failed reading for removed rules, and tells once', async () => {
    await sync(at('c1', many(3)));
    for (const code of ['AUTH', 'AUTH', 'AUTH'] as const) await sync(failing(code));
    expect(Object.values(await states())).toEqual(['test', 'test', 'test']);
    expect((await repo()).problem).toMatchObject({ code: 'AUTH' });
    expect(await notices()).toHaveLength(1);
    expect((await runs()).filter((r) => !r.success)).toHaveLength(1);
    await sync(at('c1', many(3)));
    expect(await repo()).toMatchObject({ problem: null, failingSince: null });
    await sync(failing('NOT_FOUND'));
    expect(await notices()).toHaveLength(2);
  });

  it('tries a passing failure again within the hour, and tells only when it lasts', async () => {
    await sync(failing('NETWORK'));
    expect(await notices()).toHaveLength(0);
    expect(new Date((await repo()).nextCheckAt!).getTime()).toBeLessThanOrEqual(Date.now() + 61 * 60_000);
    await db.updateTable('sigma_repositories').set({ failing_since: new Date(Date.now() - 4 * 3_600_000) }).where('id', '=', repoId).where('organization_id', '=', orgId).execute();
    await sync(failing('NETWORK'));
    await sync(failing('NETWORK'));
    expect(await notices()).toHaveLength(1);
  });

  it('turns an unknown error into a code, without its text', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    await sync(async () => { throw new Error('fatal: got SECRETTOKEN'); });
    expect(JSON.stringify(said.mock.calls)).not.toContain('SECRETTOKEN');
    said.mockRestore();
    const row = await db.selectFrom('sigma_repositories').selectAll().where('id', '=', repoId).where('organization_id', '=', orgId).executeTakeFirstOrThrow();
    expect(row.last_error).toBe('INTERNAL');
    expect(row.claimed_at).toBeNull();
  });

  describe('review changes first', () => {
    beforeEach(() => repositoryService.update(orgId, repoId, { updateMode: 'review' }));

    it('sets the changes aside and applies them as they were shown', async () => {
      await sync(at('c1', { 'a.yml': text('alpha', 'A'), 'b.yml': 'title: [' }));
      expect(await rules()).toHaveLength(0);
      const [run] = await runs();
      expect(run).toMatchObject({ state: 'waiting', applying: false, added: 1, invalid: 1, imported: 0 });
      expect(await decideRun(orgId, run.id, userId, true)).toMatchObject({ commit: 'c1' });
      expect((await runs())[0]).toMatchObject({ state: 'waiting', applying: true, decidedBy: userId });
      // The branch has moved meanwhile: what was accepted is what is applied.
      await sync(at('c9', { 'a.yml': text('evil', 'A') }));
      expect(await states()).toEqual({ alpha: 'test' });
      expect((await rules())[0].state_changed_by).toBe(userId);
      expect((await runs()).find((r) => r.id === run.id)).toMatchObject({ state: 'applied', imported: 1, applying: false });
      const { changes } = await listSyncChanges({ organizationId: orgId, runId: run.id, kind: 'added', limit: 10, offset: 0 });
      expect(changes[0].ruleId).toBe((await rules())[0].id);
      expect((await repo()).currentCommit).toBe('c1');
    });

    it('finishes an accepted run that was cut short, without adding twice', async () => {
      await sync(at('c1', { 'a.yml': text('alpha', 'A'), 'b.yml': text('beta', 'B') }));
      const [run] = await runs();
      await decideRun(orgId, run.id, userId, true);
      await db.insertInto('sigma_rules').values({
        organization_id: orgId, title: 'Finds alpha', sigma_id: 'A', logsource: {}, detection: {}, state: 'test', email_recipients: [],
        repository_id: repoId, repository_path: 'a.yml', repository_position: 0,
      } as any).execute();
      await sync(at('c1', {}));
      expect(await states()).toEqual({ alpha: 'test', beta: 'test' });
      expect((await runs())[0]).toMatchObject({ state: 'applied', failed: 0 });
    });

    it('does not propose again what was dismissed, until asked or until it moves', async () => {
      await sync(at('c1', { 'a.yml': text('alpha', 'A') }));
      await decideRun(orgId, (await runs())[0].id, userId, false);
      await sync(at('c1', { 'a.yml': text('alpha', 'A') }));
      expect((await repo()).waitingRunId).toBeNull();
      await repositoryService.requestSync(orgId, repoId);
      await runDueSources('git', { reader: at('c1', { 'a.yml': text('alpha', 'A') }) });
      expect((await repo()).waitingRunId).not.toBeNull();
      await sync(at('c2', { 'a.yml': text('alpha', 'A'), 'b.yml': text('beta', 'B') }));
      expect((await runs()).filter((r) => r.state === 'waiting')).toHaveLength(1);
      expect((await runs())[0]).toMatchObject({ added: 2, commitHash: 'c2' });
    });

    it('decides once, and only inside the organization', async () => {
      await sync(at('c1', { 'a.yml': text('alpha', 'A') }));
      const [run] = await runs();
      const other = await createTestContext();
      expect(await decideRun(other.organization.id, run.id, other.user.id, true)).toBeNull();
      const answers = await Promise.all([decideRun(orgId, run.id, userId, true), decideRun(orgId, run.id, userId, false)]);
      expect(answers.filter((a) => a === 'decided')).toHaveLength(1);
    });
  });

  it('goes back to a commit', async () => {
    await sync(at('c1', { 'a.yml': text('alpha', 'A') }));
    await sync(at('c2', { 'a.yml': text('alpha new', 'A') }));
    const pin = 'a'.repeat(40);
    await repositoryService.update(orgId, repoId, { pinnedCommit: pin });
    let asked: string | null = null;
    await sync(async (row, known) => { asked = row.pinned_commit; return at(pin, { 'a.yml': text('alpha', 'A') })(row, known); });
    expect(asked).toBe(pin);
    expect(await states()).toEqual({ alpha: 'test' });
    expect(await repo()).toMatchObject({ currentCommit: pin, pinnedCommit: pin });
  });

  it('adds the rules turned off when the plan has no room, all of them', async () => {
    await db.insertInto('organization_entitlements').values({ organization_id: orgId, capability: 'sigma.max_active_rules', enabled: null, limit_value: 2 }).execute();
    capabilities.invalidate(orgId);
    await sync(at('c1', many(3)));
    expect(Object.values(await states())).toEqual(['off', 'off', 'off']);
    const [run] = await runs();
    expect((await listSyncEntries({ organizationId: orgId, runId: run.id, status: 'warning', limit: 10, offset: 0 })).total).toBe(3);
  });

  it('takes a rule whose date or author make no sense', async () => {
    await sync(at('c1', { 'a.yml': text('alpha', 'A', 'date: someday\nauthor: 12\n') }));
    expect((await rules())[0]).toMatchObject({ state: 'test', date: null, author: '12' });
  });

  it('keeps rules with the same id from two sources and says so', async () => {
    await createTestSigmaRule({ organizationId: orgId, sigmaId: 'A', title: 'Mine' });
    await sync(at('c1', { 'a.yml': text('alpha', 'A') }));
    const [run] = await runs();
    const { changes } = await listSyncChanges({ organizationId: orgId, runId: run.id, limit: 10, offset: 0 });
    expect(changes[0].message).toContain('"Mine"');
    expect(await rules()).toHaveLength(2);
  });

  describe('two at once', () => {
    it('gives a source to one worker, and reads one repository at a time', async () => {
      const second = await connect({ url: 'https://git.example.com/acme/other.git' });
      const now = new Date(Date.now() + 1000);
      const claims = await Promise.all([claimNext('git', now), claimNext('git', now), claimNext('git', now)]);
      const taken = claims.filter((c) => c !== null);
      expect(taken).toHaveLength(1);
      expect([repoId, second.id]).toContain(taken[0]!.id);
      await new Claim(taken[0]!).release();
      expect((await claimNext('git', now))!.id).not.toBe(taken[0]!.id);
    });

    it('stops a worker whose claim was taken over, and frees what a dead one left', async () => {
      const old = (await claimNext('git', new Date(Date.now() + 1000)))!;
      const claim = new Claim(old);
      await db.updateTable('sigma_repositories').set({ claimed_at: new Date(Date.now() - STALE_CLAIM_MS - 1000) }).where('id', '=', repoId).where('organization_id', '=', orgId).execute();
      await expect(claim.renew()).rejects.toMatchObject({ code: 'INTERRUPTED' });
      expect(await claim.release({ last_error: 'AUTH' })).toBe(false);
      await runDueSources('git', { reader: failing('AUTH'), shouldStop: () => true });
      const view = await repo();
      expect(view).toMatchObject({ syncing: false, enabled: true, problem: { code: 'INTERRUPTED' } });
      // Not at once: reading it may be what ended the worker.
      expect(new Date(view.nextCheckAt!).getTime()).toBeGreaterThan(Date.now() + 60_000);

      // The second time in a row it is paused, and the admins are told.
      await db.updateTable('sigma_repositories').set({ claimed_at: new Date(Date.now() - STALE_CLAIM_MS - 1000) }).where('id', '=', repoId).where('organization_id', '=', orgId).execute();
      await runDueSources('git', { reader: failing('AUTH'), shouldStop: () => true });
      expect(await repo()).toMatchObject({ syncing: false, enabled: false });
      expect((await notices()).map((n) => n.title)).toEqual(['"Rules" was paused']);
    });

    it('refuses to change or remove a repository while it is read', async () => {
      const row = (await claimSource(repoId, orgId))!;
      await expect(repositoryService.update(orgId, repoId, { branch: 'dev' })).rejects.toMatchObject({ statusCode: 409 });
      await expect(repositoryService.remove(orgId, repoId, 'keep')).rejects.toMatchObject({ statusCode: 409 });
      await new Claim(row).release();
      expect((await repositoryService.update(orgId, repoId, { branch: 'dev' })).branch).toBe('dev');
    });

    it('serves the organization that has waited longest, however many repositories another has', async () => {
      const busy = await createTestContext();
      for (let i = 0; i < 4; i++) await connect({ url: `https://git.example.com/busy/${i}.git` }, busy.organization.id, busy.user.id);
      await db.updateTable('sigma_repositories').set({ next_check_at: new Date(Date.now() - 60_000) }).where('organization_id', '=', busy.organization.id).execute();
      const order: string[] = [];
      await runDueSources('git', { reader: async (row) => { order.push(row.organization_id === orgId ? 'mine' : 'busy'); return null; } });
      expect(order).toHaveLength(5);
      expect(order.indexOf('mine')).toBeLessThanOrEqual(1);
    });
  });

  it('picks a time at night that is always the same for a source', () => {
    const now = new Date(2026, 11, 22, 12, 0, 0);
    const next = nextNight('x', now);
    expect(next).toEqual(nextNight('x', now));
    expect(next.getTime()).toBeGreaterThan(now.getTime());
    expect(next.getHours() * 60 + next.getMinutes()).toBeGreaterThanOrEqual(150);
    expect(next.getHours() * 60 + next.getMinutes()).toBeLessThan(330);
  });
});
