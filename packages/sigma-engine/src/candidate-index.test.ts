import { describe, expect, it } from 'vitest';
import { CandidateIndex } from './candidate-index.js';
import { SigmaConditionEvaluator, loadRules } from './index.js';

const detections: Record<string, any>[] = [];
const add = (selections: Record<string, unknown>, condition: string | string[]) => detections.push({ ...selections, condition });

// Every kind of value under every modifier that the index has to understand.
for (const key of ['a', 'a|contains', 'a|startswith', 'a|endswith', 'a|cased', 'a|contains|cased', 'a|windash|contains', 'a|contains|all']) {
  for (const value of ['foo', 'Foo Bar', '*oo*', 'f?o', '*', '', 'x-enc', ['foo', 'bar'], ['', 'zz'], 7, true, 'ΑΣ', 'İx', 'a\\*b', ['foo', null], null]) {
    if (value === null && key !== 'a') continue;
    add({ s: { [key]: value } }, 's');
    add({ s: { [key]: value }, t: { b: 'foo' } }, 's and not t');
    add({ s: { [key]: value }, t: { b: 'foo' } }, 'not s and t');
    add({ s: { [key]: value }, t: { 'b|contains': 'ba' } }, 's or t');
  }
}
add({ s: { 'a|re': 'fo+' } }, 's');
add({ s: { 'a|re|i': '^FOO$' }, t: { b: 'foo' } }, 's or t');
add({ s: { 'a|re': 'x.*bar|^FO{2}$' } }, 's');
add({ s: { 'a|re|i': '(?:foo|z+)\\s?b' } }, 's');
add({ s: { 'a|re': 'İ|f.o' } }, 's');
add({ s: { '|re': 'fo+bar' } }, 's');
add({ s: { 'a|cidr': '10.0.0.0/8' } }, 's');
add({ s: { 'a|gt': 5 } }, 's');
add({ s: { 'a|exists': true } }, 's');
add({ s: { 'a|exists': false } }, 's');
add({ s: { 'a|base64offset|contains': 'foo bar' } }, 's');
add({ s: { 'a|utf16le|base64offset|contains': 'foo' } }, 's');
add({ s: ['foo', 'bar'] }, 's');
add({ s: ['foo', { b: 'bar' }] }, 's');
add({ s: { '|all': ['foo', 'bar'] } }, 's');
add({ s: [{ a: 'foo' }, { b: 'bar', a: 'x' }] }, 's');
add({ s1: { a: 'foo' }, s2: { b: 'bar' }, s3: { c: 1 } }, '1 of s*');
add({ s1: { a: 'foo' }, s2: { b: 'bar' }, s3: { c: 1 } }, '2 of s*');
add({ s1: { a: 'foo' }, s2: { b: 'bar' } }, 'all of them');
add({ s1: { a: 'foo' }, s2: { b: 'bar' } }, 'not 1 of s*');
add({ s1: { a: 'foo' }, s2: { b: 'bar' } }, ['s1', 's2']);
add({ s: { 'n.x': 'foo' } }, 's');

const values: unknown[] = [
  'foo', 'FOO', 'xfoobar', 'foo bar', 'Foo Bar', 'fao', 'x-enc', 'x/enc', 'x–enc', '', 'bar', 7, '7', true, null, 10, 'ΑΣ', 'ας', 'ασ', 'İx',
  'a*b', 'aab', '10.1.2.3', ['foo', 'bar'], ['zz'], [], [null], { k: 'foo' }, [{ x: 'foo' }], 'Zm9vIGJhcg==', 'ZgBvAG8A', 'K-foo',
];
const events: Record<string, unknown>[] = [{}, { n: { x: 'foo' } }, { 'n.x': 'foo' }, { n: [{ x: 'no' }, { x: 'Foo' }] }];
for (const a of values) for (const b of [undefined, 'foo', 'bar', 'nothing']) events.push(b === undefined ? { a } : { a, b, c: 1 });

describe('the index of candidate rules', () => {
  const index = new CandidateIndex(detections);

  it('never leaves out a rule that matches', () => {
    const missed: unknown[] = [];
    let matches = 0;
    for (const event of events) {
      const candidates = new Set(index.candidates({ ...event }));
      detections.forEach((detection, i) => {
        if (!SigmaConditionEvaluator.evaluateDetection(detection, { ...event })) return;
        matches++;
        if (!candidates.has(i)) missed.push({ detection, event });
      });
    }
    expect(missed).toEqual([]);
    expect(matches).toBeGreaterThan(5_000); // the comparison is not empty
  });

  it('gives the candidates in the order of the rules, once each', () => {
    for (const event of events) {
      const found = [...index.candidates({ ...event })];
      expect(found).toEqual([...new Set(found)].sort((x, y) => x - y));
    }
  });

  it('leaves out nearly every rule about something else', () => {
    const many = Array.from({ length: 3000 }, (_, i) => ({ s: { 'CommandLine|contains': `tool-${i}-run`, Image: 'cmd.exe' }, condition: 's' }));
    expect([...new CandidateIndex(many).candidates({ Image: 'cmd.exe', CommandLine: 'x tool-42-run y' })]).toEqual([42]);
  });
});

it('starts counting events again before the marks run out', () => {
  const index = new CandidateIndex([{ s: { a: 'x' }, condition: 's' }, { s: { 'a|contains': 'x' }, condition: 's' }]);
  Object.assign(index, { event: 0xffffffff - 2 });
  for (let i = 0; i < 6; i++) expect(index.candidates({ a: 'x' })).toEqual([0, 1]);
});

describe('a set of rules', () => {
  it('answers as if every rule had been evaluated', () => {
    const yaml = detections.map((detection, i) => JSON.stringify({ title: `r${i}`, id: `r${i}`, logsource: { product: 'any' }, detection }));
    const set = loadRules(yaml);
    expect(set.rules.length).toBeGreaterThan(400);
    for (const event of events) {
      const expected = set.rules.filter((r) => SigmaConditionEvaluator.evaluateDetection(r.detection, { ...event })).map((r) => r.id);
      expect(set.match(event).map((m) => m.rule.id)).toEqual(expected);
    }
  });
});
