import { describe, it, expect } from 'vitest';
import { diffSource, needsConfirmation, type StoredRule } from '../../../../modules/sigma/sources/diff.js';
import type { SourceRule, SourceRules } from '../../../../modules/sigma/sources/rule-files.js';

const next = (path: string, sigmaId: string | null, hash = 'h', position = 0): SourceRule => ({
  path, position, sigmaId, title: `T ${path}`, hash, yaml: `yaml ${hash}`, level: null, tags: [], description: null,
});
const had = (path: string, sigmaId: string | null, extra: Partial<StoredRule> = {}): StoredRule => ({
  id: `rule-${path}-${sigmaId}-${extra.position ?? 0}`, title: `T ${path}`, sigmaId, path, position: 0, hash: 'h', yaml: 'yaml h', removed: false, running: true, ...extra,
});
const source = (rules: SourceRule[], extra: Partial<SourceRules> = {}): SourceRules => ({ rules, invalid: [], otherFiles: [], ...extra });
const run = (stored: StoredRule[], s: SourceRules, addNew = true, elsewhere?: Map<string, string>) => diffSource(stored, s, { addNew, elsewhere });
const kinds = (d: ReturnType<typeof run>) => d.changes.map((c) => `${c.kind} ${c.previousPath ? `${c.previousPath} > ` : ''}${c.path}:${c.position}`);

describe('source differences', () => {
  it('finds nothing when nothing changed', () => {
    const d = run([had('a', '1'), had('b', null)], source([next('a', '1'), next('b', null)]));
    expect(d).toEqual({ changes: [], unchanged: ['rule-a-1-0', 'rule-b-null-0'], stopping: 0 });
  });

  it('tells added, changed, moved and removed rules apart', () => {
    const stored = [had('a', '1'), had('b', '2'), had('c', '3'), had('d', '4', { running: false })];
    const d = run(stored, source([next('a', '1', 'new'), next('x/b', '2'), next('e', '5')]));
    expect(kinds(d)).toEqual(['changed a:0', 'moved b > x/b:0', 'added e:0', 'removed c:0', 'removed d:0']);
    expect(d.changes[0]).toMatchObject({ ruleId: stored[0].id, beforeYaml: 'yaml h', afterYaml: 'yaml new' });
    expect(d.changes[1]).toMatchObject({ ruleId: stored[1].id, beforeYaml: null });
    expect(d.stopping).toBe(1);
  });

  it('keeps the identity of a rule moved and changed at once, or given another id', () => {
    expect(kinds(run([had('a', '1')], source([next('b', '1', 'new')])))).toEqual(['changed a > b:0']);
    expect(kinds(run([had('a', '1')], source([next('a', '9', 'new')])))).toEqual(['changed a:0']);
    expect(kinds(run([had('a', null)], source([next('a', '1', 'new')])))).toEqual(['changed a:0']);
  });

  it('follows a rule whose old file now holds another one', () => {
    const stored = had('a', '1');
    const d = run([stored], source([next('a', '2'), next('b', '1')]));
    expect(d.changes.find((c) => c.path === 'b')).toMatchObject({ kind: 'moved', ruleId: stored.id });
    expect(d.changes.find((c) => c.path === 'a')).toMatchObject({ kind: 'added', ruleId: null });
  });

  it('follows the rules of one file when one is taken out', () => {
    const stored = [had('a', '1'), had('a', '2', { position: 1 }), had('a', '3', { position: 2 })];
    expect(kinds(run(stored, source([next('a', '2', 'h', 0), next('a', '3', 'h', 1)])))).toEqual(['moved a:0', 'moved a:1', 'removed a:0']);
  });

  it('keeps a copy as a new rule and says the id is used twice', () => {
    const d = run([had('a', '1')], source([next('a', '1'), next('copy', '1')]));
    expect(kinds(d)).toEqual(['added copy:0']);
    expect(d.changes[0].message).toMatch(/more than one rule with this id/);
    const other = run([], source([next('a', '1')]), true, new Map([['1', 'From SigmaHQ']]));
    expect(other.changes[0].message).toMatch(/Another source already has .*"From SigmaHQ"/);
  });

  it('never takes a file it cannot read for a removal', () => {
    const invalid = { path: 'a', position: null, sigmaId: null, title: null, message: 'It is not valid YAML' };
    const d = run([had('a', '1'), had('b', '2')], source([], { invalid: [invalid], otherFiles: ['b'] }));
    expect(kinds(d)).toEqual(['invalid b:0', 'invalid a:0']);
    expect(d.changes.every((c) => c.ruleId !== null)).toBe(true);
    expect(d.changes[1].message).toBe('It is not valid YAML. The rule stays as it was.');
    expect(d.stopping).toBe(0);
  });

  it('brings a removed rule back without calling it new', () => {
    const gone = had('a', null, { removed: true, running: false, position: -3 });
    const d = run([gone], source([next('a', null)]));
    expect(d.changes[0]).toMatchObject({ kind: 'added', ruleId: gone.id });
    expect(run([gone], source([])).changes).toEqual([]);
  });

  it('follows only the rules already taken when nothing is to be added', () => {
    const invalid = { path: 'z', position: 0, sigmaId: null, title: null, message: 'x' };
    expect(kinds(run([had('a', '1')], source([next('b', '1'), next('c', '7')], { invalid: [invalid] }), false))).toEqual(['moved a > b:0']);
  });

  it('leaves alone a rule newer than what it reads, and one taken twice', () => {
    expect(run([had('a', '1', { newerThanSource: true, hash: 'x' }), had('b', '2', { newerThanSource: true })], source([next('a', '1')]))).toEqual({ changes: [], unchanged: [], stopping: 0 });
    expect(run([had('a', '1'), had('a', '1', { id: 'twin' })], source([next('a', '1')])).changes).toEqual([]);
  });

  it('asks before removing all the rules, or many', () => {
    const many = Array.from({ length: 20 }, (_, i) => had(`r${i}`, `${i}`));
    const after = (n: number) => needsConfirmation(run(many, source(many.slice(n).map((r) => next(r.path, r.sigmaId)))), many);
    expect([0, 1, 4, 5, 20].map(after)).toEqual([false, false, false, true, true]);
    const two = many.slice(0, 2);
    expect(needsConfirmation(run(two, source([])), two)).toBe(true);
    expect(needsConfirmation(run(two, source([next('r0', '0')])), two)).toBe(false);
  });
});
