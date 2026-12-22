import { describe, it, expect } from 'vitest';
import { diffSource, goesOnAsItWas, isKept, turnsOff, type StoredRule } from '../../../../modules/sigma/sources/diff.js';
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
    expect(d).toEqual({ changes: [], unchanged: ['rule-a-1-0', 'rule-b-null-0'], bytes: 20, textBytes: expect.any(Number) });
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
    expect(lost.changes.filter((c) => c.hold).map((c) => c.title)).toEqual(['one', 'two']);
    // As many rules as before: the place says who is who.
    // In production another title may be another rule: a person says so.
    expect(run(stored, source([named('uno', 0), named('two', 1)])).changes).toMatchObject([{ kind: 'changed', ruleId: stored[0].id, hold: true, message: expect.stringContaining('the same rule as "one", which is in production') }]);
    expect(run([{ ...stored[0], state: 'test' }, stored[1]], source([named('uno', 0), named('two', 1)])).changes[0].hold).toBeUndefined();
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
    expect(d.changes.some((c) => c.hold)).toBe(false);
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
    expect(run([had('a', '1', { newerThanSource: true, hash: 'x' }), had('b', '2', { newerThanSource: true })], source([next('a', '1')]))).toMatchObject({ changes: [], unchanged: [] });
    expect(run([had('a', '1'), had('a', '1', { id: 'twin' })], source([next('a', '1')])).changes).toEqual([]);
  });

  it('holds the removals when they are all the rules, or many, or in production', () => {
    const many = Array.from({ length: 20 }, (_, i) => had(`r${i}`, `${i}`));
    const held = (n: number, stored = many) => run(stored, source(stored.slice(n).map((r) => next(r.path, r.sigmaId)))).changes.filter((c) => c.hold).length;
    expect([0, 1, 4, 5, 20].map((n) => held(n))).toEqual([0, 0, 0, 5, 20]);
    expect(held(3, many.map((r, i) => (i === 0 ? { ...r, state: 'production' } : r)))).toBe(1);
    expect(held(2, many.slice(0, 2))).toBe(2);
    expect(held(1, many.slice(0, 2))).toBe(0);
  });

  it('tells apart two rules of a file with the same id', () => {
    const named = (title: string, position: number, hash = title) => next('a', 'X', hash, position, title);
    const stored = [had('a', 'X', { id: 'first', title: 'one', hash: 'one', state: 'production' }), had('a', 'X', { id: 'second', title: 'two', hash: 'two', position: 1, state: 'off' })];
    expect(run(stored, source([named('two', 0), named('one', 1)])).changes.map((c) => [c.kind, c.ruleId])).toEqual([['moved', 'second'], ['moved', 'first']]);
    expect(run(stored, source([named('two', 0, 'x'), named('one', 1, 'y')])).changes.map((c) => [c.kind, c.ruleId])).toEqual([['changed', 'second'], ['changed', 'first']]);
    // The same title too, both edited and swapped: production asks.
    const alike = stored.map((r) => ({ ...r, title: 'same' }));
    expect(run(alike, source([named('same', 0, 'x'), named('same', 1, 'y')])).changes.map((c) => [c.kind, !!c.hold])).toEqual([['changed', true], ['changed', false]]);
    // One of them is gone: the other does not take its state.
    expect(run(stored, source([named('two', 0)])).changes.map((c) => [c.kind, c.ruleId, !!c.hold])).toEqual([['moved', 'second', false], ['removed', 'first', true]]);
  });

  it('never gives a rule in production to another, or stops it, without a person: random edits', () => {
    type Rule = { key: string; id: string | null; title: string; body: string };
    let seed = 11;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    const wrong: string[] = [];
    let asked = 0;
    for (let i = 0; i < 6000; i++) {
      let n = 0;
      const fresh = (): Rule => { const key = `k${n++}`; return { key, id: [null, `id-${key}`, 'shared'][rnd(3)], title: rnd(4) ? `T ${key}` : 'Same title', body: `${key}-1` }; };
      const files: Record<string, Rule[]> = {};
      for (let f = 0; f < 1 + rnd(3); f++) files[`f${f}`] = Array.from({ length: 1 + rnd(3) }, fresh);
      const sourceOf = () => Object.entries(files).flatMap(([path, rules]) => rules.map((r, position) => next(path, r.id, r.body, position, r.title)));
      const stored = sourceOf().map((r): StoredRule => ({ id: r.hash.split('-')[0], title: r.title, sigmaId: r.sigmaId, path: r.path, position: r.position, hash: r.hash, state: (['production', 'test', 'off'] as const)[rnd(3)], removed: false }));
      for (let e = 0; e < 1 + rnd(3); e++) {
        const names = Object.keys(files);
        if (names.length === 0) break;
        const f = names[rnd(names.length)];
        const at = rnd(files[f].length);
        const rule = files[f][at];
        const edits = [
          () => { rule.body = `${rule.key}-e${e}`; },
          () => { rule.body = `${rule.key}-e${e}`; rule.title = `N${e} ${rule.key}`; },
          () => { files[f].splice(at, 1); (files[`n${e}`] ??= []).push(rule); },
          () => { files[f].reverse(); },
          () => { files[f].splice(at, 0, fresh()); },
          () => { files[f].splice(at, 1); },
          () => { files[f][at] = fresh(); },
        ];
        edits[rnd(edits.length)]();
        for (const k of Object.keys(files)) if (files[k].length === 0) delete files[k];
      }
      const keyAt = new Map(Object.entries(files).flatMap(([path, rules]) => rules.map((r, position) => [`${path}:${position}`, r.key] as const)));
      const state = new Map(stored.map((r) => [r.id, r.state]));
      const now = sourceOf();
      // The same id, or the same title in the same file, and nobody else has it: nothing can tell them apart.
      const alone = <T extends { path: string; title: string; sigmaId: string | null }>(all: T[], r: T) =>
        (r.sigmaId !== null && all.filter((x) => x.sigmaId === r.sigmaId).length === 1) || all.filter((x) => x.path === r.path && x.title === r.title).length === 1;
      for (const c of run(stored, source(now)).changes) {
        if (!c.ruleId) continue;
        const was = stored.find((r) => r.id === c.ruleId)!;
        const is = now.find((r) => r.path === c.path && r.position === c.position);
        const alike = is && ((was.sigmaId !== null && was.sigmaId === is.sigmaId) || (was.path === is.path && was.title === is.title)) && alone(stored, was) && alone(now, is);
        const other = c.kind !== 'removed' && keyAt.get(`${c.path}:${c.position}`) !== c.ruleId && !alike;
        if (c.hold) asked++;
        if ((other || c.kind === 'removed') && state.get(c.ruleId) === 'production' && !c.hold) wrong.push(`${c.kind} ${JSON.stringify([was, is && { ...is, key: keyAt.get(`${c.path}:${c.position}`) }])}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(asked).toBeGreaterThan(100);
  });

  it('leaves a running rule with its text when the engine cannot run the new one', () => {
    const text = (tail: string) => `title: T\nlogsource:\n  product: linux\ndetection:\n  s:\n    a: 1\n  condition: s${tail}\n`;
    const { rules } = readRuleFiles([{ path: 'a', content: Buffer.from(text(' | count() > 5')) }]);
    const diff = (state: StoredRule['state'], path = 'a') =>
      diffSource([had(path, null, { title: 'T', state, check: { support_version: 1, support_problems: null, conversion_status: 'success', sigmahq_path: null, repository_id: 'r' } })], source(rules), { addNew: true }, whyItWouldStop);
    const [inProduction] = diff('production').changes;
    expect(inProduction).toMatchObject({ kind: 'changed', ruleId: 'rule-a-null-0', hold: true });
    expect(turnsOff(inProduction)).toBe(true);
    expect(diff('test').changes).toMatchObject([{ kind: 'invalid', ruleId: 'rule-a-null-0', afterYaml: null }]);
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
