import { describe, it, expect } from 'vitest';
import { addressProblem, branchProblem, folderProblem, nameFromAddress } from './repository-fields';

describe('fields of a repository', () => {
  it('accepts the addresses people clone from', () => {
    for (const url of [
      'https://github.com/acme/rules',
      ' https://github.com/acme/rules.git ',
      'https://gitlab.com/group/tree/blob/rules.git',
      'https://git.example.com:8443/rules/',
    ]) expect(addressProblem(url)).toBeNull();
  });

  it('says what to do with the others', () => {
    expect(addressProblem('')).toMatch(/Enter the address/);
    expect(addressProblem('git@github.com:acme/rules.git')).toMatch(/SSH/);
    expect(addressProblem('ssh://git@example.com/rules.git')).toMatch(/SSH/);
    expect(addressProblem('github.com/acme/rules')).toMatch(/full address/);
    expect(addressProblem('http://example.com/rules.git')).toMatch(/https/);
    expect(addressProblem('https://bot:secret@example.com/rules.git')).toMatch(/token/);
    expect(addressProblem('https://github.com/acme/rules/tree/main/linux')).toMatch(/page inside/);
    expect(addressProblem('https://gitlab.com/acme/rules/-/tree/main')).toMatch(/page inside/);
    expect(addressProblem('https://example.com/rules?x=1')).toMatch(/from the \?/);
    expect(addressProblem('https://github.com/')).toMatch(/path/);
  });

  it('names a repository after its address', () => {
    expect(nameFromAddress('https://github.com/acme/rules.git/')).toBe('rules');
    expect(nameFromAddress('https://github.com')).toBe('');
  });

  it('knows a branch and a folder', () => {
    for (const ok of ['', 'main', 'release/1.2', 'v1.0']) expect(branchProblem(ok)).toBeNull();
    for (const bad of ['a b', '-x', 'a..b', 'a.lock']) expect(branchProblem(bad)).not.toBeNull();
    for (const ok of ['', '/', 'rules/linux/']) expect(folderProblem(ok)).toBeNull();
    for (const bad of ['../x', 'a//b', 'a\\b']) expect(folderProblem(bad)).not.toBeNull();
  });
});
