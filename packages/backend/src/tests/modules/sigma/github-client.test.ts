import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceError } from '../../../modules/sigma/sources/errors.js';
import type { SourceRule } from '../../../modules/sigma/sources/rule-files.js';

const releases = vi.hoisted(() => ({ currentRelease: vi.fn(), releaseToBrowse: vi.fn(), openPackage: vi.fn() }));
vi.mock('../../../modules/sigma/sources/sigmahq-releases.js', () => releases);

import { SigmaHQClient } from '../../../modules/sigma/github-client.js';

const rule = (path: string, title: string, tags: string[] = []): SourceRule => ({
  path, position: 0, sigmaId: `id-${path}`, title, hash: `hash-${path}`, yaml: `title: ${title}\n`, level: 'high', tags, description: `About ${title}`,
});
const RULES = [
  rule('rules/linux/auditd/a.yml', 'Audit tampering', ['attack.t1562']),
  rule('rules/linux/builtin/b.yml', 'Shell started'),
  rule('rules/linux_extra/c.yml', 'Another folder'),
  rule('rules/windows/process_creation/d.yml', 'Whoami execution', ['attack.t1033']),
  rule('rules-emerging-threats/2026/Malware/e.yml', 'New malware'),
];

function hasPackage(tag = 'r2026-07-01') {
  const release = { tag, publishedAt: new Date('2026-07-09') };
  releases.currentRelease.mockResolvedValue(release);
  releases.releaseToBrowse.mockResolvedValue(release);
  releases.openPackage.mockResolvedValue({ ...release, content: { rules: RULES, invalid: [], otherFiles: [] }, byPath: new Map(RULES.map((r) => [r.path, r])) });
}

describe('SigmaHQ catalog', () => {
  let client: SigmaHQClient;
  beforeEach(() => {
    vi.resetAllMocks();
    client = new SigmaHQClient();
    hasPackage();
  });

  it('lists every rule with its tags, importable only when the server has a package', async () => {
    expect(await client.listAll()).toMatchObject({ release: 'r2026-07-01', importable: true });
    expect((await client.listAll()).rules[3]).toEqual({
      path: 'rules/windows/process_creation/d.yml', title: 'Whoami execution', level: 'high', tags: ['attack.t1033'],
    });
    releases.releaseToBrowse.mockRejectedValue(new SourceError('RELEASE_UNAVAILABLE'));
    const shipped = await client.listAll();
    expect(shipped.importable).toBe(false);
    expect(shipped.rules.some((r) => r.tags.includes('attack.t1059.001'))).toBe(true);
  });

  it('gives the release as the version of the rules', async () => {
    expect(await client.getLatestCommit()).toBe('r2026-07-01');
  });

  it('counts the rules of each first level folder, emerging threats apart', async () => {
    const categories = await client.getCategories();
    expect(categories.map((c) => [c.name, c.path, c.ruleCount, c.subcategories])).toEqual([
      ['emerging-threats', 'rules-emerging-threats', 1, ['2026']],
      ['linux', 'rules/linux', 2, ['auditd', 'builtin']],
      ['linux_extra', 'rules/linux_extra', 1, []],
      ['windows', 'rules/windows', 1, ['process_creation']],
    ]);
    expect((await client.buildCategoryTree())[1]).toEqual({ name: 'linux', path: 'rules/linux', type: 'category', ruleCount: 2, children: [] });
  });

  it('lists a folder without the one that only starts like it', async () => {
    expect((await client.fetchRulesByCategory('linux')).map((r) => r.path)).toEqual(['rules/linux/auditd/a.yml', 'rules/linux/builtin/b.yml']);
    expect((await client.fetchRulesByCategory('rules-emerging-threats')).map((r) => r.name)).toEqual(['e.yml']);
    expect((await client.getRulesForCategory('rules/windows', true))[0]).toEqual({
      path: 'rules/windows/process_creation/d.yml', name: 'd.yml', category: 'windows/process_creation',
      downloadUrl: 'https://raw.githubusercontent.com/SigmaHQ/sigma/r2026-07-01/rules/windows/process_creation/d.yml', sha: 'hash-rules/windows/process_creation/d.yml',
      title: 'Whoami execution', level: 'high', description: 'About Whoami execution', tags: ['attack.t1033'],
    });
    expect(Object.keys((await client.getRulesForCategory('rules/windows'))[0])).toEqual(['path', 'name', 'category', 'downloadUrl', 'sha']);
    expect(await client.fetchAllRules()).toHaveLength(5);
  });

  it('gives the text of a rule by path or by address, and of nothing else', async () => {
    expect(await client.fetchRule('rules/linux/auditd/a.yml')).toBe('title: Audit tampering\n');
    expect(await client.fetchRule('https://raw.githubusercontent.com/SigmaHQ/sigma/master/rules/linux/auditd/a.yml')).toBe('title: Audit tampering\n');
    for (const path of ['rules/../../etc/passwd', 'https://evil.example.com/rules/linux/auditd/a.yml', 'rules/linux/none.yml']) {
      await expect(client.fetchRule(path)).rejects.toThrow('not in this SigmaHQ release');
    }
  });

  it('finds rules that hold every word', async () => {
    expect((await client.searchRules('WHOAMI execution')).map((r) => r.name)).toEqual(['d.yml']);
    expect((await client.searchRules('t1562', 'linux')).map((r) => r.name)).toEqual(['a.yml']);
    expect(await client.searchRules('whoami tampering')).toEqual([]);
  });

  it('still lists the rules without a package, and says why it cannot import', async () => {
    for (const ask of [releases.currentRelease, releases.releaseToBrowse]) ask.mockRejectedValue(new SourceError('RELEASE_UNAVAILABLE'));
    expect((await client.fetchAllRules()).length).toBeGreaterThan(3000);
    expect((await client.getCategories()).map((c) => c.name)).toContain('windows');
    expect((await client.searchRules('whoami')).length).toBeGreaterThan(0);
    await expect(client.fetchRule('rules/linux/auditd/a.yml')).rejects.toMatchObject({ code: 'RELEASE_UNAVAILABLE' });
    hasPackage();
    expect(await client.fetchAllRules()).toHaveLength(5);
  });
});
