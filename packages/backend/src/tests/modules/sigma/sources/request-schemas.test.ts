import { describe, it, expect } from 'vitest';
import { branchName, createRepositoryBody, folderPath, repositoryUrl, token, updateRepositoryBody, updateSigmaHQBody } from '../../../../modules/sigma/sources/request-schemas.js';

const ORG = '11111111-1111-4111-8111-111111111111';

describe('what the API accepts about sources', () => {
  it('takes the address people copy, and tidies it', () => {
    expect(repositoryUrl.parse(' https://GitHub.com/acme/rules.git/ ')).toBe('https://github.com/acme/rules.git');
    expect(repositoryUrl.parse('https://git.example.com:8443/a/b')).toBe('https://git.example.com:8443/a/b');
  });

  it.each(['http://github.com/a/b', 'git@github.com:a/b.git', 'ssh://git@github.com/a/b', 'file:///etc/passwd', 'https://github.com', 'https://github.com/a/b?x=1', 'https://github.com/a/b#main', 'rules', ''])(
    'refuses %s', (url) => expect(repositoryUrl.safeParse(url).success).toBe(false)
  );

  it('refuses a token in the address without repeating it', () => {
    const result = createRepositoryBody.safeParse({ organizationId: ORG, name: 'r', url: 'https://user:SECRETTOKEN@github.com/a/b.git' });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error!.issues)).toMatch(/Leave the token out/);
    expect(JSON.stringify(result.error!.issues)).not.toContain('SECRETTOKEN');
    const spaced = token.safeParse('SECRET TOKEN');
    expect(JSON.stringify(spaced.error!.issues)).not.toContain('SECRET');
  });

  it('knows a branch name and a folder', () => {
    for (const name of ['main', 'feature/x', 'v1.0', 'release-1']) expect(branchName.parse(name)).toBe(name);
    for (const name of ['a b', 'a..b', '-x', '/x', 'x/', 'x.lock', 'a~1', 'a^', 'x@{1}', 'a//b', 'x\n']) {
      expect(branchName.safeParse(name === 'x\n' ? 'x\ny' : name).success, name).toBe(false);
    }
    expect(folderPath.parse('/rules/linux/')).toBe('rules/linux');
    expect(folderPath.parse('/')).toBe('');
    for (const path of ['../x', 'a/../b', 'a//b', './a', 'a\\b']) expect(folderPath.safeParse(path).success, path).toBe(false);
  });

  it('leaves out what was not sent, and takes null as "remove"', () => {
    expect(updateRepositoryBody.parse({ organizationId: ORG, token: null })).toEqual({ organizationId: ORG, token: null });
    expect(updateRepositoryBody.safeParse({ organizationId: ORG, pinnedCommit: 'abc1234' }).success).toBe(false);
    expect(createRepositoryBody.safeParse({ organizationId: ORG, name: 'r', url: 'https://github.com/a/b', username: 'me' }).success).toBe(false);
    expect(updateSigmaHQBody.parse({ organizationId: ORG, pinnedRelease: 'r2026-07-01' }).pinnedRelease).toBe('r2026-07-01');
    expect(updateSigmaHQBody.safeParse({ organizationId: ORG, pinnedRelease: '../x' }).success).toBe(false);
  });
});
