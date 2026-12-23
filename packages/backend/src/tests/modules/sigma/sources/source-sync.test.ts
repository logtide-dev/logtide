import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../database/index.js';
import { capabilities } from '../../../../capabilities/facade.js';
import { getSyncChange, listSyncChanges, listSyncEntries, listSyncRuns } from '../../../../modules/sigma/sync-results.js';
import { setRuleState } from '../../../../modules/sigma/rule-state.js';
import { SigmaDetectionEngine } from '../../../../modules/sigma/detection-engine.js';
import { loadedRuleBytes, ruleTextBytes } from '../../../../modules/sigma/organization-size.js';
import { Claim, claimNext, claimSource, nextNight, STALE_CLAIM_MS } from '../../../../modules/sigma/sources/claims.js';
import { SourceError, type SourceErrorCode } from '../../../../modules/sigma/sources/errors.js';
import type { SourceReader } from '../../../../modules/sigma/sources/reading.js';
import { repositoryService } from '../../../../modules/sigma/sources/repository-service.js';
import { applyChanges, emptyResult } from '../../../../modules/sigma/sources/apply.js';
import { diffSource } from '../../../../modules/sigma/sources/diff.js';
import { loadStoredRules } from '../../../../modules/sigma/sources/stored-rules.js';
import { readRuleFiles, textHash } from '../../../../modules/sigma/sources/rule-files.js';
import { decideRun } from '../../../../modules/sigma/sources/runs.js';
import { letGoOfSources, runDueSources, startTakingSources } from '../../../../modules/sigma/sources/sync.js';
import { createTestAlertRule, createTestContext, createTestSigmaRule } from '../../../helpers/factories.js';

const text = (word: string, id: string | null = null, extra = '') =>
  `title: Finds ${word}\n${id ? `id: ${id}\n` : ''}level: high\n${extra}logsource:\n  product: linux\ndetection:\n  selection:\n    message|contains: '${word}'\n  condition: selection\n`;
const many = (n: number, from = 0) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`rules/r${i + from}.yml`, text(`w${i + from}`, `id-${i + from}`)]));

/** A repository made of files, at a commit. */
const at = (commit: string, files: Record<string, string>): SourceReader => async (_row, known) => {
  if (known.includes(commit)) return { commit, rules: null };
  const { tooMuch, ...rules } = readRuleFiles(Object.entries(files).map(([path, content]) => ({ path, content: Buffer.from(content) })));
  if (tooMuch) throw new SourceError('RULES_TOO_LARGE');
  return { commit, rules };
};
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

  it('turns off a rule in test that is gone, tells the admins, and never deletes it', async () => {
    await sync(at('c1', many(8)));
    const one = (await rules())[0];
    const { [one.repository_path!]: _gone, ...rest } = many(8);
    await sync(at('c2', rest));
    const gone = (await rules()).find((r) => r.id === one.id)!;
    expect(gone.state).toBe('off');
    expect(gone.source_removed_at).not.toBeNull();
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

  it('never stops a rule in production without asking, not even one', async () => {
    await sync(at('c1', many(8)));
    const one = (await rules())[0];
    const alert = await createTestAlertRule({ organizationId: orgId, enabled: true });
    await db.updateTable('sigma_rules').set({ alert_rule_id: alert.id }).where('id', '=', one.id).where('organization_id', '=', orgId).execute();
    await setRuleState([one.id], 'production', { organizationId: orgId, userId });
    const { [one.repository_path!]: _gone, ...rest } = many(8);
    await sync(at('c2', rest));
    expect((await rules()).find((r) => r.id === one.id)!.state).toBe('production');
    const [run] = await runs();
    expect(run).toMatchObject({ state: 'waiting', removed: 1 });
    expect((await notices())[0].message).toContain(one.title);
    await decideRun(orgId, run.id, userId, true);
    await sync(at('c2', rest));
    expect((await rules()).find((r) => r.id === one.id)!.state).toBe('off');
    expect((await db.selectFrom('alert_rules').select('enabled').where('id', '=', alert.id).executeTakeFirstOrThrow()).enabled).toBe(false);
  });

  it('gives a rule added above others a state of its own, and leaves them theirs', async () => {
    await sync(at('c1', { 'a.yml': `${text('one')}---\n${text('two')}` }));
    await setRuleState((await rules()).filter((r) => r.title === 'Finds one').map((r) => r.id), 'production', { organizationId: orgId, userId });
    await setRuleState((await rules()).filter((r) => r.title === 'Finds two').map((r) => r.id), 'off', { organizationId: orgId, userId });
    await sync(at('c2', { 'a.yml': `${text('zero')}---\n${text('one')}---\n${text('two')}` }));
    expect(await states()).toEqual({ zero: 'test', one: 'production', two: 'off' });
    expect((await rules()).map((r) => [r.title, r.repository_position])).toEqual([['Finds zero', 0], ['Finds one', 1], ['Finds two', 2]]);
  });

  it.each([0, 1, 2, 3])('loses no rule and no state when it is cut short, at check %i', async (checks) => {
    const files = (edited: string) => ({ ...many(150), 'a.yml': `${text('one')}${edited}---\n${text('two')}${edited}` });
    await sync(at('c1', files('')));
    const before = await rules();
    const ids = before.filter((r) => /one|two/.test(r.title)).map((r) => r.id);
    await setRuleState(ids, 'production', { organizationId: orgId, userId });
    const next = Object.fromEntries(Object.entries(files('# edited\n')).map(([path, content]) => [path, `${content}# again\n`]));
    const origin = { organizationId: orgId, repositoryId: repoId };
    const read = readRuleFiles(Object.entries(next).map(([path, content]) => ({ path, content: Buffer.from(content) })));
    const stored = await loadStoredRules(origin);
    const diff = diffSource(stored, read, { addNew: true });
    let left = checks;
    const stop = async () => { if (left-- <= 0) throw new SourceError('INTERRUPTED'); };
    await applyChanges({ ...origin, projectId: null, commit: 'c2', initialState: 'test', userId: null, stillInCharge: stop }, diff.changes, emptyResult()).catch(() => {});
    expect((await rules()).every((r) => r.repository_position >= 0)).toBe(true);
    await sync(at('c2', next));
    const after = await rules();
    expect(after.map((r) => r.id).sort()).toEqual(before.map((r) => r.id).sort());
    expect(after.filter((r) => ids.includes(r.id)).map((r) => r.state)).toEqual(['production', 'production']);
    expect(after.every((r) => r.raw_yaml!.endsWith('# again\n') || r.repository_position === 0)).toBe(true);
  });

  it('keeps detecting with the old text when the engine cannot run the new one, and leaves the choice to a person', async () => {
    const files = (tail: string, mark = '') => Object.fromEntries(Object.entries(many(4)).map(([path, content]) => [path, content.replace('condition: selection', `condition: selection${tail}`) + mark]));
    await sync(at('c1', files('')));
    const all = await rules();
    await setRuleState([all[0].id, all[1].id], 'production', { organizationId: orgId, userId });
    await setRuleState([all[3].id], 'off', { organizationId: orgId, userId });

    await sync(at('c2', { ...files(' | count() > 5'), 'new.yml': text('new', 'N') }));
    expect(await states()).toEqual({ w0: 'production', w1: 'production', w2: 'test', w3: 'off', new: 'test' });
    const now = await rules();
    expect(now.filter((r) => /w[012]$/.test(r.title)).every((r) => !r.raw_yaml!.includes('count()') && r.support_problems === null)).toBe(true);
    const [waiting, applied] = await runs();
    expect(waiting).toMatchObject({ state: 'waiting', changed: 2 });
    expect(applied).toMatchObject({ state: 'applied', added: 1, changed: 1, invalid: 1 });
    const { changes } = await listSyncChanges({ organizationId: orgId, runId: waiting.id, limit: 1, offset: 0 });
    expect(changes[0].message).toMatch(/cannot run its new text.*goes on with the text it had\. Accepting this turns it off\.$/);
    expect((await notices()).map((n) => n.title)).toEqual(['2 rules wait for your decision']);

    await sync(at('c3', { ...files(' | count() > 5', '# touched\n'), 'new.yml': text('new', 'N') }));
    expect(await notices()).toHaveLength(1);
    // One fixed at the source, one accepted as it is.
    const mixed = files(' | count() > 5', '# touched\n');
    await sync(at('c4', { ...mixed, 'rules/r0.yml': files('', '# fixed\n')['rules/r0.yml'], 'new.yml': text('new', 'N') }));
    expect((await rules()).find((r) => r.title === 'Finds w0')!.raw_yaml).toContain('# fixed');
    const [last] = await runs();
    expect(last).toMatchObject({ state: 'waiting', changed: 1 });
    await decideRun(orgId, last.id, userId, true);
    await sync(at('c4', {}));
    expect(await states()).toMatchObject({ w0: 'production', w1: 'off', w2: 'test' });
    expect((await rules()).find((r) => r.title === 'Finds w1')!.raw_yaml).toContain('count()');
  });

  it('keeps the states of two rules with the same id when they change places, and asks before one becomes another', async () => {
    await sync(at('c1', { 'a.yml': `${text('one', 'X')}---\n${text('two', 'X')}`, 'b.yml': text('three') }));
    const id = async (word: string) => (await rules()).find((r) => r.title === `Finds ${word}`)!.id;
    await setRuleState([await id('one'), await id('three')], 'production', { organizationId: orgId, userId });
    await setRuleState([await id('two')], 'off', { organizationId: orgId, userId });
    await sync(at('c2', { 'a.yml': `${text('two', 'X')}---\n${text('one', 'X')}`, 'b.yml': text('another') }));
    expect(await states()).toEqual({ one: 'production', two: 'off', three: 'production' });
    const [run] = await runs();
    expect(run).toMatchObject({ state: 'waiting', changed: 1 });
    await decideRun(orgId, run.id, userId, true);
    await sync(at('c2', {}));
    expect(await states()).toEqual({ one: 'production', two: 'off', another: 'production' });
  });

  it('survives a file of tens of thousands of broken documents', async () => {
    await sync(at('c1', { 'a.yml': text('alpha', 'A') }));
    const broken = '[\n---\n'.repeat(80_000);
    await sync(at('c2', { 'a.yml': broken, ...Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`x${i}.yml`, 'title: ['])) }));
    expect(await states()).toEqual({ alpha: 'test' });
    const [run] = await runs();
    const { total, changes } = await listSyncChanges({ organizationId: orgId, runId: run.id, limit: 200, offset: 200 });
    expect(total).toBe(301);
    expect(changes.at(-1)!.path).toBe('and 201 more');
    expect((await listSyncEntries({ organizationId: orgId, runId: run.id, limit: 1, offset: 0 })).total).toBe(301);
  });

  const heavy = (name: string, where: 'detection' | 'logsource') => {
    const list = `[${Array(300).fill('*a').join(',')}]`;
    return `title: ${name}\nid: ${name}\nx: &a "${'q'.repeat(800)}"\nlogsource:\n  product: linux\n${where === 'logsource' ? `  definition: ${list}\n` : ''}detection:\n  s:\n    f|contains: ${where === 'detection' ? list : 'z'}\n  condition: s\n`;
  };
  const batch = (letter: string, n: number, where: 'detection' | 'logsource') => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${letter}${i}.yml`, heavy(`${letter}${i}`, where)]));

  it('counts everything the engine loads, wherever the aliases are, and the rules the repository has dropped', async () => {
    await sync(at('c0', batch('x', 100, 'logsource')));
    expect((await repo()).problem).toMatchObject({ code: 'RULES_TOO_LARGE' });

    for (const [commit, where] of [['a', 'detection'], ['b', 'logsource'], ['c', 'detection']] as const) {
      await sync(at(commit, batch(commit, 60, where)));
      const [run] = await runs();
      if (run?.state === 'waiting') {
        await decideRun(orgId, run.id, userId, true);
        await sync(at(commit, {}));
      }
    }
    expect((await repo()).problem).toMatchObject({ code: 'TOO_MUCH_FOR_ORGANIZATION' });
    expect(await rules()).toHaveLength(120);
    await setRuleState((await rules()).map((r) => r.id), 'production', { organizationId: orgId, userId });
    const loaded = await SigmaDetectionEngine.loadActiveRules(orgId);
    expect(loaded).toHaveLength(120);
    const counted = await loadedRuleBytes(orgId);
    expect(counted).toBeLessThanOrEqual(32 * 2 ** 20);
    expect(JSON.stringify(loaded).length).toBeLessThan(counted * 1.05);
  });

  it('counts the text too, comments and dropped rules included, and does not read what it does not need', async () => {
    await repositoryService.update(orgId, repoId, { initialState: 'off' });
    const comment = `# ${'c'.repeat(97)}\n`.repeat(4000);
    const batch = (letter: string) => Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`${letter}${i}.yml`, text(`${letter}${i}`, `${letter}${i}`) + comment]));
    for (const commit of ['a', 'b', 'c']) {
      await sync(at(commit, batch(commit)));
      const [run] = await runs();
      if (run?.state === 'waiting') {
        await decideRun(orgId, run.id, userId, true);
        await sync(at(commit, {}));
      }
    }
    expect((await repo()).problem).toMatchObject({ code: 'TOO_MUCH_FOR_ORGANIZATION' });
    expect(await rules()).toHaveLength(70);
    expect(await loadedRuleBytes(orgId)).toBeLessThan(100_000);
    expect(await ruleTextBytes(orgId)).toBeGreaterThan(26 * 2 ** 20);
    const stored = await loadStoredRules({ organizationId: orgId, repositoryId: repoId });
    expect(stored).toHaveLength(70);
    expect(JSON.stringify(stored).length).toBeLessThan(100_000);
  });

  it('looks at the size again when several sources are accepted together', async () => {
    const ids = [repoId, ...(await Promise.all([1, 2].map((n) => connect({ name: `More ${n}`, url: `https://git.example.com/acme/${n}.git` })))).map((r) => r.id)];
    for (const [i, id] of ids.entries()) {
      await repositoryService.update(orgId, id, { updateMode: 'review' });
      await db.updateTable('sigma_repositories').set({ next_check_at: new Date(Date.now() + 3_600_000) }).where('organization_id', '=', orgId).execute();
      await sync(at(`c${i}`, batch(`r${i}x`, 60, 'detection')), id);
    }
    for (const [i, id] of ids.entries()) {
      const { waitingRunId } = await repositoryService.get(orgId, id);
      await decideRun(orgId, waitingRunId!, userId, true);
      await sync(at(`c${i}`, {}), id);
    }
    expect(await rules()).toHaveLength(120);

    // The third one waits again, and says how much room is missing.
    const last = ids[2];
    const view = () => repositoryService.get(orgId, last);
    const { waitingRunId, problem } = await view();
    expect(problem).toBeNull();
    const [run] = await listSyncRuns(orgId, last);
    expect(run).toMatchObject({ id: waitingRunId, state: 'waiting', applying: false, decidedBy: null, added: 60, commitHash: 'c2' });
    const over = ((await loadedRuleBytes(orgId)) * 1.5 - 32 * 2 ** 20) / 2 ** 20;
    const notice = (await notices()).find((n) => /do not fit$/.test(n.title))!;
    const said = Number(/would take ([\d.]+) MB more than the 32 MB/.exec(notice.message!)![1]);
    expect(Math.abs(said - over)).toBeLessThan(0.3);
    const { entries } = await listSyncEntries({ organizationId: orgId, runId: run.id, limit: 5, offset: 0 });
    expect(entries).toEqual([expect.objectContaining({ status: 'error', message: expect.stringContaining(`${said.toFixed(1)} MB more`) })]);

    // It reads newer commits, which take the place of the one that did not fit.
    await sync(at('c3', batch('smaller', 5, 'detection')), last);
    expect((await listSyncRuns(orgId, last)).map((r) => [r.commitHash, r.state])).toEqual([['c3', 'waiting'], ['c2', 'replaced']]);
    await decideRun(orgId, (await view()).waitingRunId!, userId, true);
    await sync(at('c3', {}), last);
    expect(await view()).toMatchObject({ currentCommit: 'c3', waitingRunId: null, problem: null });
    expect(await rules()).toHaveLength(125);
    expect((await notices()).filter((n) => /do not fit$/.test(n.title))).toHaveLength(1);
  });

  it('accepted changes that do not fit can be dismissed, or accepted again once there is room', async () => {
    const other = (await connect({ name: 'Other', url: 'https://git.example.com/acme/other.git' })).id;
    await repositoryService.update(orgId, repoId, { updateMode: 'review' });
    await db.updateTable('sigma_repositories').set({ next_check_at: new Date(Date.now() + 3_600_000) }).where('organization_id', '=', orgId).execute();
    await sync(at('c1', batch('mine', 60, 'detection')));
    await sync(at('o1', batch('other', 60, 'detection')), other);
    const fill = (description: string | null) =>
      db.updateTable('sigma_rules').set({ description }).where('organization_id', '=', orgId).where('sigma_id', '=', 'other0').execute();
    await fill('d'.repeat(6 * 2 ** 20));
    const accept = async () => {
      const { waitingRunId } = await repo();
      expect(await decideRun(orgId, waitingRunId!, userId, true)).toMatchObject({ commit: 'c1' });
      await sync(at('c1', {}));
    };
    await accept();
    expect(await rules()).toHaveLength(60);
    await accept();
    expect(await rules()).toHaveLength(60);
    await fill(null);
    await accept();
    expect(await rules()).toHaveLength(120);
    expect(await repo()).toMatchObject({ currentCommit: 'c1', waitingRunId: null });

    const more = { ...batch('mine', 60, 'detection'), ...batch('more', 4, 'detection') };
    await sync(at('c2', more));
    await fill('d'.repeat(6 * 2 ** 20));
    const { waitingRunId } = await repo();
    await decideRun(orgId, waitingRunId!, userId, true);
    await sync(at('c2', {}));
    expect(await decideRun(orgId, waitingRunId!, userId, false)).toMatchObject({ commit: 'c2' });
    await sync(at('c2', {}));
    expect(await repo()).toMatchObject({ waitingRunId: null, problem: null });
    expect(await rules()).toHaveLength(120);
  });

  it('keeps the answer about a dropped rule however many runs follow, until the source gives it again', { timeout: 60_000 }, async () => {
    const p = { 'p.yml': text('p', 'P') };
    const files = (n: number) => ({ 'x.yml': text(`x${n}`, 'X'), 'y.yml': text('y', 'Y') });
    await sync(at('c0', { ...files(0), ...p }));
    await setRuleState([(await rules()).find((r) => r.sigma_id === 'P')!.id], 'production', { organizationId: orgId, userId });
    await sync(at('c1', files(1)));
    const asked = (await repo()).waitingRunId!;
    await decideRun(orgId, asked, userId, false);
    const kept = async () => (await db.selectFrom('sigma_sync_runs').select('id').where('organization_id', '=', orgId).execute()).map((r) => r.id);
    for (let n = 2; n < 36; n++) {
      await sync(at(`c${n}`, files(n)));
      expect((await repo()).waitingRunId).toBeNull();
    }
    expect(await kept()).toContain(asked);
    expect(await kept()).toHaveLength(31);
    expect(await notices()).toHaveLength(1);

    // Back and gone again: another question, and the old answer goes with the old runs.
    await sync(at('back', { ...files(36), ...p }));
    expect(await kept()).not.toContain(asked);
    await sync(at('gone', files(37)));
    expect((await repo()).waitingRunId).not.toBeNull();
  });

  it('asks about a rule put in production while the source was being compared', async () => {
    const all = { ...many(8), 'x.yml': text('old') };
    await sync(at('c1', all));
    const id = async (word: string) => (await rules()).find((r) => r.title === `Finds ${word}`)!.id;
    const [gone, replaced] = [await id('w0'), await id('old')];
    const { 'rules/r0.yml': _gone, ...rest } = many(8);
    const files = { ...rest, 'x.yml': text('other') };
    await sync(async (_row, _known, compareWith) => {
      const { stored, options } = await compareWith!([]);
      const { tooMuch: _none, ...source } = readRuleFiles(Object.entries(files).map(([path, content]) => ({ path, content: Buffer.from(content) })));
      const diff = diffSource(stored, source, options);
      expect(diff.changes.some((c) => c.hold)).toBe(false);
      await setRuleState([gone, replaced], 'production', { organizationId: orgId, userId });
      return { commit: 'c2', diff };
    });
    expect(await states()).toMatchObject({ w0: 'production', old: 'production' });
    expect((await rules()).find((r) => r.id === gone)!.source_removed_at).toBeNull();
    const [run] = await runs();
    expect(run).toMatchObject({ state: 'waiting', removed: 1, changed: 1 });
    const { changes } = await listSyncChanges({ organizationId: orgId, runId: run.id, kind: 'changed', limit: 1, offset: 0 });
    expect(changes[0].message).toMatch(/which is in production.*stays out until its text changes\.$/);
    expect((await notices()).map((n) => n.title)).toEqual(['2 rules wait for your decision']);
    await decideRun(orgId, run.id, userId, true);
    await sync(at('c2', {}));
    expect(await states()).toMatchObject({ w0: 'off', other: 'production' });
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
        repository_id: repoId, repository_path: 'a.yml', repository_position: 0, repository_commit: 'c1', source_hash: textHash(text('alpha', 'A')),
      } as any).execute();
      await sync(at('c1', {}));
      expect(await states()).toEqual({ alpha: 'test', beta: 'test' });
      expect((await runs())[0]).toMatchObject({ state: 'applied', failed: 0 });
    });

    it('applies nothing accepted for an address the repository has left', async () => {
      await sync(at('c1', { 'a.yml': text('old', 'A') }));
      const [run] = await runs();
      await decideRun(orgId, run.id, userId, true);
      await repositoryService.update(orgId, repoId, { url: 'https://git.example.com/other/rules.git' });
      await sync(at('n1', { 'b.yml': text('new', 'B') }));
      expect(await rules()).toEqual([]);
      expect((await runs()).map((x) => [x.commitHash, x.state])).toEqual([['n1', 'waiting'], ['c1', 'replaced']]);
    });

    it('leaves alone a rule that is no longer as it was shown', async () => {
      await repositoryService.update(orgId, repoId, { updateMode: 'auto' });
      await sync(at('c1', { 'a.yml': text('alpha', 'A'), 'b.yml': text('beta', 'B') }));
      await repositoryService.update(orgId, repoId, { updateMode: 'review' });
      await sync(at('c2', { 'a.yml': text('alpha two', 'A'), 'b.yml': text('beta two', 'B') }));
      const [run] = await runs();
      await db.updateTable('sigma_rules').set({ raw_yaml: text('alpha newer', 'A'), title: 'Finds alpha newer' }).where('organization_id', '=', orgId).where('sigma_id', '=', 'A').execute();
      await decideRun(orgId, run.id, userId, true);
      await sync(at('c2', {}));
      expect(Object.keys(await states()).sort()).toEqual(['alpha newer', 'beta two']);
      const { entries } = await listSyncEntries({ organizationId: orgId, runId: run.id, status: 'warning', limit: 10, offset: 0 });
      expect(entries.map((e) => e.message)).toEqual(['The rule has changed since these changes were shown, so it was left as it is']);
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

    it('decides while the address changes, without a deadlock', async () => {
      for (let i = 0; i < 20; i++) {
        await sync(at(`c${i}`, { 'a.yml': text('old', 'A') }));
        const [run] = await runs();
        expect(run.state).toBe('waiting');
        const outcome = await Promise.allSettled([
          decideRun(orgId, run.id, userId, true),
          repositoryService.update(orgId, repoId, { url: `https://git.example.com/other/${i}.git` }),
        ]);
        expect(outcome.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
        await sync(at(`n${i}`, {}));
        expect(await rules()).toEqual([]);
      }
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
    const { entries } = await listSyncEntries({ organizationId: orgId, runId: run.id, status: 'warning', limit: 10, offset: 0 });
    expect(entries.map((e) => e.message)).toEqual(['3 new rules were added turned off: the plan has no room for more active rules']);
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

    it('takes nothing more once the worker is stopping, and leaves no trace of a crash', async () => {
      let reads = 0;
      try {
        await sync(async () => { reads++; await letGoOfSources(); return { commit: 'c1', rules: readRuleFiles([]) }; });
        expect(await runDueSources('git', { reader: at('c1', {}) })).toBe(0);
      } finally {
        startTakingSources();
      }
      expect(reads).toBe(1);
      expect(await repo()).toMatchObject({ syncing: false, enabled: true, problem: null });
      expect(await runDueSources('git', { reader: at('c1', { 'a.yml': text('alpha', 'A') }) })).toBe(1);
      expect(await states()).toEqual({ alpha: 'test' });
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
