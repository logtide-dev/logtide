import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { db } from '../../../../database/index.js';
import { __setSafeFetchImpl } from '../../../../utils/ssrf-guard.js';
import { sigmaSyncService } from '../../../../modules/sigma/sync-service.js';
import { listSyncChanges, listSyncRuns } from '../../../../modules/sigma/sync-results.js';
import { currentRelease, forgetReleases, latestRelease, namedRelease, openPackage, storedReleases } from '../../../../modules/sigma/sources/sigmahq-releases.js';
import { addMissingSigmaHQRows, claimSigmaHQ, sigmahqView, updateSigmaHQ } from '../../../../modules/sigma/sources/sigmahq-source.js';
import { decideRun } from '../../../../modules/sigma/sources/runs.js';
import { Refused } from '../../../../modules/sigma/refused.js';
import * as trials from '../../../../modules/sigma/rule-trials.js';
import { runDueSources } from '../../../../modules/sigma/sources/sync.js';
import { createTestAlertRule, createTestContext, createTestSigmaRule } from '../../../helpers/factories.js';

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '140.82.121.4' }]) }));

const text = (word: string, id: string) =>
  `title: Finds ${word}\nid: ${id}\nauthor: Somebody\nlevel: high\nlogsource:\n  product: linux\ndetection:\n  selection:\n    message|contains: '${word}'\n  condition: selection\n`;

/** A zip with the bytes a real one has, as far as the reader looks. */
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(content));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(Buffer.byteLength(content), 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    parts.push(local, Buffer.from(name), data);
    list.push(head, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...list, end]);
}

interface Published { tag: string; at: string; files: Record<string, string>; digest?: string }

/** GitHub, with these releases; the first is the latest. */
function github(...releases: Published[]) {
  const asked: { url: string; authorization: string | null }[] = [];
  __setSafeFetchImpl(async (input, init) => {
    const url = String(input);
    asked.push({ url, authorization: new Headers(init.headers as HeadersInit).get('authorization') });
    const wanted = releases.find((r) => (url.endsWith('/releases/latest') ? r === releases[0] : url.includes(r.tag)));
    if (!wanted) return new Response('{}', { status: 404 });
    const archive = zip(wanted.files);
    if (url.endsWith('.zip')) return new Response(new Uint8Array(archive));
    return Response.json({
      tag_name: wanted.tag, published_at: wanted.at,
      assets: [{ name: 'sigma_all_rules.zip', digest: wanted.digest ?? `sha256:${createHash('sha256').update(archive).digest('hex')}`, browser_download_url: `https://github.com/SigmaHQ/sigma/releases/download/${wanted.tag}/sigma_all_rules.zip` }],
    });
  });
  forgetReleases();
  return asked;
}

const JULY: Published = { tag: 'r2026-07-01', at: '2026-07-09T00:00:00Z', files: { 'rules/linux/a.yml': text('alpha', 'A'), 'rules/linux/b.yml': text('beta', 'B'), 'rules/linux/c.yml': text('gamma', 'C') } };
const OCTOBER: Published = { tag: 'r2026-10-01', at: '2026-10-09T00:00:00Z', files: { 'rules/linux/a.yml': text('alpha two', 'A'), 'rules/linux/moved/b.yml': text('beta', 'B'), 'rules/linux/new.yml': text('new', 'N') } };

describe('SigmaHQ as a source', () => {
  let orgId: string;

  beforeEach(async () => {
    await db.deleteFrom('sigma_repositories').execute();
    await db.deleteFrom('sigmahq_releases').execute();
    orgId = (await createTestContext()).organization.id;
  });
  // The global cleanup leaves the releases: a made up one would be the catalog of every later test file.
  afterAll(async () => {
    forgetReleases();
    await db.deleteFrom('sigmahq_releases').execute();
  });

  afterEach(() => {
    __setSafeFetchImpl(null);
    forgetReleases();
  });

  const rules = () => db.selectFrom('sigma_rules').selectAll().where('organization_id', '=', orgId).orderBy('sigma_id').execute();
  const runs = () => listSyncRuns(orgId, 'sigmahq');
  const night = async () => {
    await db.updateTable('sigma_repositories').set({ next_check_at: new Date(Date.now() - 1000) }).where('organization_id', '=', orgId).execute();
    await runDueSources('sigmahq');
  };
  const take = (...names: string[]) => sigmaSyncService.syncFromSigmaHQ({ organizationId: orgId, selection: { rules: names.map((n) => `rules/linux/${n}.yml`) }, autoCreateAlerts: false });

  it('downloads a release once, checks it and keeps it', async () => {
    const asked = github(JULY);
    const [one, two] = await Promise.all([latestRelease(), latestRelease()]);
    expect(one).toEqual({ tag: 'r2026-07-01', publishedAt: new Date(JULY.at) });
    expect(two).toEqual(one);
    expect((await openPackage(await currentRelease())).content.rules).toHaveLength(3);
    expect(asked.filter((r) => r.url.endsWith('.zip'))).toHaveLength(1);
    expect(asked.filter((r) => r.url.endsWith('.zip'))[0].authorization).toBeNull();
    const [row] = await db.selectFrom('sigmahq_releases').select(['tag', 'sha256']).execute();
    expect(row).toEqual({ tag: 'r2026-07-01', sha256: createHash('sha256').update(zip(JULY.files)).digest('hex') });
  });

  it('keeps nothing that is damaged, empty or not there', async () => {
    github({ ...JULY, digest: 'sha256:00' });
    await expect(latestRelease()).rejects.toMatchObject({ code: 'BAD_PACKAGE' });
    github({ ...JULY, files: { 'README.md': 'x' } });
    await expect(latestRelease()).rejects.toMatchObject({ code: 'BAD_PACKAGE' });
    await expect(namedRelease('r2020-01-01')).rejects.toMatchObject({ code: 'RELEASE_NOT_FOUND' });
    __setSafeFetchImpl(async () => { throw new Error('no network'); });
    forgetReleases();
    await expect(latestRelease()).rejects.toMatchObject({ code: 'RELEASE_UNAVAILABLE' });
    expect(await storedReleases()).toEqual([]);
  });

  it('imports the rules chosen, and nightly follows only those', async () => {
    github(JULY);
    expect(await take('a', 'b')).toMatchObject({ success: true, imported: 2, commitHash: 'r2026-07-01' });
    expect((await rules()).map((r) => [r.sigma_id, r.state, r.sigmahq_commit, r.author])).toEqual([['A', 'test', 'r2026-07-01', 'Somebody'], ['B', 'test', 'r2026-07-01', 'Somebody']]);
    const [imported] = await runs();
    expect((await listSyncChanges({ organizationId: orgId, runId: imported.id, limit: 10, offset: 0 })).changes.map((c) => c.kind)).toEqual(['added', 'added']);

    github(OCTOBER, JULY);
    await night();
    const now = await rules();
    expect(now.map((r) => [r.sigma_id, r.title, r.sigmahq_path])).toEqual([['A', 'Finds alpha two', 'rules/linux/a.yml'], ['B', 'Finds beta', 'rules/linux/moved/b.yml']]);
    expect((await runs())[0]).toMatchObject({ commitHash: 'r2026-10-01', changed: 2, added: 0, removed: 0 });
    expect(await sigmahqView(orgId)).toMatchObject({ currentRelease: 'r2026-10-01', releases: [{ tag: 'r2026-10-01' }, { tag: 'r2026-07-01' }], problem: null });
  });

  it('turns off a rule SigmaHQ has dropped, and goes back to a release', async () => {
    github(JULY);
    await take('a', 'b', 'c');
    github(OCTOBER, JULY);
    await night();
    expect((await rules()).find((r) => r.sigma_id === 'C')).toMatchObject({ state: 'off' });
    await updateSigmaHQ(orgId, { pinnedRelease: 'r2026-07-01' });
    await runDueSources('sigmahq');
    const back = await rules();
    expect(back.find((r) => r.sigma_id === 'A')!.title).toBe('Finds alpha');
    expect(back.find((r) => r.sigma_id === 'C')).toMatchObject({ state: 'off', source_removed_at: null });
    expect(await sigmahqView(orgId)).toMatchObject({ currentRelease: 'r2026-07-01', pinnedRelease: 'r2026-07-01' });
  });

  it('leaves the alert of a dropped rule that was already off as it is', async () => {
    github(JULY);
    await take('a', 'c');
    const alert = await createTestAlertRule({ organizationId: orgId, enabled: true });
    // As the upgrade leaves it: the rule is off, its alert goes on.
    await db.updateTable('sigma_rules').set({ state: 'off', alert_rule_id: alert.id }).where('organization_id', '=', orgId).where('sigma_id', '=', 'C').execute();
    github(OCTOBER, JULY);
    await night();
    expect((await rules()).find((r) => r.sigma_id === 'C')).toMatchObject({ state: 'off', linked_alert_paused: false, source_removed_at: expect.any(Date) });
    expect((await db.selectFrom('alert_rules').select('enabled').where('id', '=', alert.id).executeTakeFirstOrThrow()).enabled).toBe(true);
  });

  it('ends without trying every sample when the organization has used its time', async () => {
    github(JULY);
    await take('a', 'b', 'c');
    for (const { id } of await rules()) {
      await db
        .insertInto('sigma_rule_samples')
        .values({ organization_id: orgId, sigma_rule_id: id, log: JSON.stringify({ message: 'x' }), should_match: true, last_matched: true, last_checked_at: new Date() } as never)
        .execute();
    }
    const tryRule = vi.spyOn(trials, 'tryRule').mockRejectedValue(new Refused(429, { error: 'no time left' }));
    github({ ...OCTOBER, files: { 'rules/linux/a.yml': text('one', 'A'), 'rules/linux/b.yml': text('two', 'B'), 'rules/linux/c.yml': text('three', 'C') } }, JULY);
    await night();
    expect((await rules()).map((r) => r.title)).toEqual(['Finds one', 'Finds two', 'Finds three']);
    expect(tryRule).toHaveBeenCalledTimes(1);
    tryRule.mockRestore();
    const left = await db.selectFrom('sigma_rule_samples').select(['last_matched', 'last_checked_at']).where('organization_id', '=', orgId).execute();
    expect(left).toEqual(Array(3).fill({ last_matched: null, last_checked_at: null }));
  });

  it('waits for a review when that is what was chosen', async () => {
    github(JULY);
    await take('a');
    await updateSigmaHQ(orgId, { updateMode: 'review' });
    github(OCTOBER, JULY);
    await night();
    expect((await rules())[0].title).toBe('Finds alpha');
    expect((await runs())[0]).toMatchObject({ state: 'waiting', changed: 1 });
  });

  it('leaves alone, after the upgrade, rules newer than the last release', async () => {
    const commit = 'a'.repeat(40);
    const known = await createTestSigmaRule({ organizationId: orgId, sigmaId: 'A', title: 'Newer text' });
    const unreleased = await createTestSigmaRule({ organizationId: orgId, sigmaId: 'Z', title: 'Not released yet' });
    for (const [rule, path] of [[known, 'rules/linux/a.yml'], [unreleased, 'rules/linux/z.yml']] as const) {
      await db.updateTable('sigma_rules').set({ sigmahq_path: path, sigmahq_commit: commit, last_synced_at: new Date('2026-08-01'), state: 'production' }).where('id', '=', rule.id).where('organization_id', '=', orgId).execute();
    }
    github(JULY);
    expect(await addMissingSigmaHQRows()).toBe(1);
    expect(await addMissingSigmaHQRows()).toBe(0);
    await night();
    expect((await rules()).map((r) => [r.title, r.state])).toEqual([['Newer text', 'production'], ['Not released yet', 'production']]);
    expect(await take('a')).toMatchObject({ imported: 0, skipped: 1 });
    expect(await sigmahqView(orgId)).toMatchObject({ newerThanRelease: 2, problem: null, rules: { total: 2, running: 2, removed: 0 } });
    expect(await db.selectFrom('notifications').select('title').where('organization_id', '=', orgId).execute()).toEqual([]);

    // The release that follows is newer than they are: from here on they are SigmaHQ's again.
    github({ ...OCTOBER, files: { ...OCTOBER.files, 'rules/linux/z.yml': text('zeta', 'Z') } }, JULY);
    await night();
    expect((await rules()).map((r) => [r.title, r.state])).toEqual([['Finds alpha two', 'production'], ['Finds zeta', 'production']]);
    expect((await sigmahqView(orgId)).newerThanRelease).toBe(0);
  });

  it('keeps a running rule that ignores its count when its text changes', async () => {
    const counting = (word: string) => text(word, 'A').replace('condition: selection', 'condition: selection | count() > 5');
    github({ ...JULY, files: { 'rules/linux/a.yml': counting('alpha') } });
    await take('a');
    // As the upgrade leaves a rule that ran before counts were checked.
    await db.updateTable('sigma_rules').set({ state: 'production', support_version: null, support_problems: null, conversion_status: 'partial' }).where('organization_id', '=', orgId).execute();
    github({ ...OCTOBER, files: { 'rules/linux/a.yml': counting('alpha two') } }, JULY);
    await night();
    const [rule] = await rules();
    expect(rule).toMatchObject({ title: 'Finds alpha two', state: 'production', enabled: true, support_notice: 'ignores_count' });
    expect(rule.support_problems?.map((p) => p.code)).toEqual(['ignores_count']);

    github({ tag: 'r2026-11-01', at: '2026-11-09T00:00:00Z', files: { 'rules/linux/a.yml': counting('alpha three') } }, OCTOBER, JULY);
    await night();
    expect((await rules())[0]).toMatchObject({ title: 'Finds alpha three', state: 'production' });
  });

  it('can be paused, and asks GitHub nothing then', async () => {
    github(JULY);
    await take('a');
    await updateSigmaHQ(orgId, { enabled: false });
    const asked = github(OCTOBER, JULY);
    await night();
    expect(asked).toEqual([]);
    expect(await sigmahqView(orgId)).toMatchObject({ enabled: false, nextCheckAt: null });
    await updateSigmaHQ(orgId, { enabled: true });
    await runDueSources('sigmahq');
    expect((await rules())[0].title).toBe('Finds alpha two');
  });

  it('updates the other rules when one in production is dropped, and asks only about that one', async () => {
    github(JULY);
    await take('a', 'b', 'c');
    await db.updateTable('sigma_rules').set({ state: 'production' }).where('organization_id', '=', orgId).execute();
    github(OCTOBER, JULY);
    await night();
    expect((await rules()).map((r) => [r.sigma_id, r.title, r.state])).toEqual([['A', 'Finds alpha two', 'production'], ['B', 'Finds beta', 'production'], ['C', 'Finds gamma', 'production']]);
    expect((await runs())[0]).toMatchObject({ state: 'waiting', removed: 1, changed: 0 });
    expect(await sigmahqView(orgId)).toMatchObject({ currentRelease: 'r2026-10-01' });
  });

  it('does not go back to an older proposal after a newer import', async () => {
    github(JULY);
    await take('a');
    await updateSigmaHQ(orgId, { updateMode: 'review' });
    github(OCTOBER, JULY);
    await night();
    const [run] = await runs();
    expect(run.state).toBe('waiting');
    github({ ...OCTOBER, tag: 'r2026-11-01', at: '2026-11-09T00:00:00Z', files: { ...OCTOBER.files, 'rules/linux/a.yml': text('alpha three', 'A') } }, OCTOBER, JULY);
    await latestRelease();
    expect(await take('a')).toMatchObject({ imported: 1 });
    await decideRun(orgId, run.id, (await db.selectFrom('users').select('id').limit(1).executeTakeFirstOrThrow()).id, true);
    await night();
    expect((await rules())[0].title).toBe('Finds alpha three');
  });

  it('does not import while the nightly update writes', async () => {
    github(JULY);
    const claim = await claimSigmaHQ(orgId);
    await expect(take('a')).rejects.toMatchObject({ statusCode: 409 });
    await claim.release();
    expect(await take('a')).toMatchObject({ imported: 1 });
  });
});
