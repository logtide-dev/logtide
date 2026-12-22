import { describe, it, expect } from 'vitest';
import { diffSource, goesOnAsItWas, isKept, type StoredRule } from '../../../../modules/sigma/sources/diff.js';
import { readRuleFiles, type InvalidRule, type SourceRule, type SourceRules } from '../../../../modules/sigma/sources/rule-files.js';
import { whyItWouldStop } from '../../../../modules/sigma/sources/would-stop.js';

const next = (path: string, sigmaId: string | null, hash = `h ${path} ${sigmaId}`, position = 0, title = `T ${path}`): SourceRule => ({
  path, position, sigmaId, title, hash, yaml: `yaml ${hash}`, level: null, tags: [], description: null, bytes: 10,
});
const had = (path: string, sigmaId: string | null, extra: Partial<StoredRule> = {}): StoredRule => ({
  id: `rule-${path}-${sigmaId}-${extra.position ?? 0}`, title: `T ${path}`, sigmaId, path, position: 0, hash: `h ${path} ${sigmaId}`, state: 'test', removed: false, ...extra,
});
const source = (rules: SourceRule[], extra: Partial<SourceRules> = {}): SourceRules => ({
  rules, invalid: [], invalidMore: 0, otherFiles: [], unreadable: [...new Set((extra.invalid ?? []).map((i) => i.path))], ...extra,
});
const run = (stored: StoredRule[], s: SourceRules, addNew = true, elsewhere?: Map<string, string>) => diffSource(stored, s, { addNew, elsewhere });
const kinds = (d: ReturnType<typeof run>) => d.changes.map((c) => `${c.kind} ${c.previousPath ? `${c.previousPath} > ` : ''}${c.path}:${c.position}`);
const broken = (path: string, position: number | null = null): InvalidRule => ({ path, position, sigmaId: null, title: null, message: 'It is not valid YAML' });

describe('source differences', () => {
  it('finds nothing when nothing changed', () => {
    const d = run([had('a', '1'), had('b', null)], source([next('a', '1'), next('b', null)]));
    expect(d).toEqual({ changes: [], unchanged: ['rule-a-1-0', 'rule-b-null-0'], needsConfirmation: false, bytes: 20 });
  });

  it('tells added, changed, moved and removed rules apart', () => {
    const stored = [had('a', '1'), had('b', '2'), had('c', '3'), had('d', '4', { state: 'off' })];
    const d = run(stored, source([next('a', '1', 'new'), next('x/b', '2', 'h b 2'), next('e', '5')]));
    expect(kinds(d)).toEqual(['changed a:0', 'moved b > x/b:0', 'added e:0', 'removed c:0', 'removed d:0']);
    expect(d.changes[0]).toMatchObject({ ruleId: stored[0].id, afterYaml: 'yaml new' });
    expect(d.changes[1]).toMatchObject({ ruleId: stored[1].id, afterYaml: null });
  });

  it('keeps the identity of a rule moved and changed at once, or given another id', () => {
    expect(kinds(run([had('a', '1')], source([next('b', '1', 'new')])))).toEqual(['changed a > b:0']);
    expect(kinds(run([had('a', '1')], source([next('a', '9', 'new')])))).toEqual(['changed a:0']);
    expect(kinds(run([had('a', null)], source([next('a', '1', 'new')])))).toEqual(['changed a:0']);
    // Another id and another title in the only place of the file: another rule.
    expect(kinds(run([had('a', '1')], source([next('a', '9', 'new', 0, 'Other')])))).toEqual(['added a:0', 'removed a:0']);
  });

  it('follows a rule without id by its text, also to another file', () => {
    expect(kinds(run([had('a', null)], source([next('b', null, 'h a null', 0, 'T b')])))).toEqual(['moved a > b:0']);
  });

  it('follows a rule whose old file now holds another one', () => {
    const stored = had('a', '1');
    const d = run([stored], source([next('a', '2', 'other'), next('b', '1', 'h a 1')]));
    expect(d.changes.find((c) => c.path === 'b')).toMatchObject({ kind: 'moved', ruleId: stored.id });
    expect(d.changes.find((c) => c.path === 'a')).toMatchObject({ kind: 'added', ruleId: null });
  });

  it('never gives the state of a rule to one added above it', () => {
    const named = (title: string, position: number, hash = title) => next('a', null, hash, position, title);
    const stored = [had('a', null, { title: 'one', hash: 'one', state: 'production' }), had('a', null, { title: 'two', hash: 'two', position: 1, state: 'off' })];
    const above = run(stored, source([named('zero', 0), named('one', 1), named('two', 2)]));
    expect(above.changes.map((c) => [c.kind, c.title, c.ruleId])).toEqual([['added', 'zero', null], ['moved', 'one', stored[0].id], ['moved', 'two', stored[1].id]]);
    // Also when the old ones have been edited: the title says who they are.
    const edited = run(stored, source([named('zero', 0), named('one', 1, 'one edited'), named('two', 2, 'two edited')]));
    expect(edited.changes.map((c) => [c.kind, c.title, c.ruleId])).toEqual([['added', 'zero', null], ['changed', 'one', stored[0].id], ['changed', 'two', stored[1].id]]);
    // Renamed, edited and pushed down all at once: nobody can tell, so nobody inherits, and production asks.
    const lost = run(stored, source([named('zero', 0), named('uno', 1), named('due', 2)]));
    expect(lost.changes.map((c) => c.kind)).toEqual(['added', 'added', 'added', 'removed', 'removed']);
    expect(lost.needsConfirmation).toBe(true);
    // As many rules as before: the place says who is who.
    expect(run(stored, source([named('uno', 0), named('two', 1)])).changes).toMatchObject([{ kind: 'changed', ruleId: stored[0].id }]);
  });

  it('follows the rules of one file when one is taken out', () => {
    const stored = [had('a', '1', { hash: 'x' }), had('a', '2', { position: 1, hash: 'y' }), had('a', '3', { position: 2, hash: 'z' })];
    expect(kinds(run(stored, source([next('a', '2', 'y', 0), next('a', '3', 'z', 1)])))).toEqual(['moved a:0', 'moved a:1', 'removed a:0']);
  });

  it('keeps a copy as a new rule and says the id is used twice', () => {
    const d = run([had('a', '1')], source([next('a', '1'), next('copy', '1', 'h a 1')]));
    expect(kinds(d)).toEqual(['added copy:0']);
    expect(d.changes[0].message).toMatch(/more than one rule with this id/);
    const other = run([], source([next('a', '1')]), true, new Map([['1', 'From SigmaHQ']]));
    expect(other.changes[0].message).toMatch(/Another source already has .*"From SigmaHQ"/);
  });

  it('never takes a file it cannot read for a removal', () => {
    const d = run([had('a', '1', { state: 'production' }), had('b', '2')], source([], { invalid: [broken('a')], otherFiles: ['b'] }));
    expect(kinds(d)).toEqual(['invalid b:0', 'invalid a:0']);
    expect(d.changes.every((c) => c.ruleId !== null)).toBe(true);
    expect(d.changes[1].message).toBe('It is not valid YAML. The rule stays as it was.');
    expect(d.needsConfirmation).toBe(false);
  });

  it('protects the rules of files that are not even listed', () => {
    const d = run([had('z', '1')], source([], { invalid: [broken('a')], invalidMore: 4000, unreadable: ['a', 'z'] }));
    expect(d.changes.map((c) => [c.kind, c.path])).toEqual([['invalid', 'a'], ['invalid', 'and 4000 more']]);
  });

  it('brings a removed rule back without calling it new', () => {
    const gone = had('a', null, { removed: true, state: 'off', position: -3 });
    const d = run([gone], source([next('a', null)]));
    expect(d.changes[0]).toMatchObject({ kind: 'added', ruleId: gone.id });
    expect(run([gone], source([])).changes).toEqual([]);
  });

  it('follows only the rules already taken when nothing is to be added', () => {
    expect(kinds(run([had('a', '1')], source([next('b', '1', 'h a 1'), next('c', '7')], { invalid: [broken('z')], invalidMore: 3 }), false))).toEqual(['moved a > b:0']);
  });

  it('leaves alone a rule newer than what it reads, and one taken twice', () => {
    expect(run([had('a', '1', { newerThanSource: true, hash: 'x' }), had('b', '2', { newerThanSource: true })], source([next('a', '1')]))).toMatchObject({ changes: [], unchanged: [], needsConfirmation: false });
    expect(run([had('a', '1'), had('a', '1', { id: 'twin' })], source([next('a', '1')])).changes).toEqual([]);
  });

  it('asks before removing all the rules, many, or one in production', () => {
    const many = Array.from({ length: 20 }, (_, i) => had(`r${i}`, `${i}`));
    const after = (n: number, stored = many) => run(stored, source(stored.slice(n).map((r) => next(r.path, r.sigmaId)))).needsConfirmation;
    expect([0, 1, 4, 5, 20].map((n) => after(n))).toEqual([false, false, false, true, true]);
    expect(after(1, many.map((r, i) => (i === 0 ? { ...r, state: 'production' } : r)))).toBe(true);
    const two = many.slice(0, 2);
    expect(run(two, source([])).needsConfirmation).toBe(true);
    expect(run(two, source([next('r0', '0')])).needsConfirmation).toBe(false);
  });

  it('leaves a running rule with its text when the engine cannot run the new one', () => {
    const text = (tail: string) => `title: T\nlogsource:\n  product: linux\ndetection:\n  s:\n    a: 1\n  condition: s${tail}\n`;
    const { rules } = readRuleFiles([{ path: 'a', content: Buffer.from(text(' | count() > 5')) }]);
    const diff = (state: StoredRule['state'], path = 'a') =>
      diffSource([had(path, null, { title: 'T', state, check: { support_version: 1, support_problems: null, conversion_status: 'success', sigmahq_path: null, repository_id: 'r' } })], source(rules), { addNew: true }, whyItWouldStop);
    expect(diff('production').changes).toMatchObject([{ kind: 'invalid', ruleId: 'rule-a-null-0', afterYaml: null }]);
    expect(isKept(diff('test').changes[0])).toBe(true);
    expect(diff('off').changes).toMatchObject([{ kind: 'changed' }]);
    expect(goesOnAsItWas('x')).toContain('goes on with the text it had');
  });

  it('takes no time over tens of thousands of broken documents', () => {
    for (const document of ['[\n---\n', 'detection:\n---\n']) {
      const content = Buffer.from(document.repeat(Math.floor((512 * 1024) / document.length)));
      const started = performance.now();
      const found = readRuleFiles([{ path: 'a.yml', content }], 5000);
      const d = run([had('a.yml', '1')], found);
      expect(performance.now() - started).toBeLessThan(1500);
      expect(found.invalid).toHaveLength(1);
      expect(d.changes).toMatchObject([{ kind: 'invalid', ruleId: 'rule-a.yml-1-0', message: 'It holds more than 1,000 documents. The rule stays as it was.' }]);
    }
  });
});
