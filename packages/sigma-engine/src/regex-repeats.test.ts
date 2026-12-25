import { describe, expect, it } from 'vitest';
import { SigmaFieldMatcher } from './field-matcher.js';
import { loadRules } from './rule-set.js';

const load = (pattern: string) =>
  loadRules(`title: t\nlogsource: { product: test }\ndetection:\n  sel:\n    A|re: ${JSON.stringify(pattern)}\n  condition: sel\n`);

describe('repeats inside repeats', () => {
  // From SigmaHQ: the outer one has an end, so the work has one too.
  it.each([
    ['\\$env:ComSpec\\[(\\s*\\d{1,3}\\s*,){2}', '$env:ComSpec[4, 15,25]'],
    ['https?://(?:0[0-9]{1,11}\\.){3}0[0-9]{1,11}', 'http://0177.0000.0000.0001/x'],
    ['https?://(?:(?:25[0-5]|(?:2[0-4]|1\\d|[1-9])?\\d)(?:\\.|\\b)){4}', 'http://10.0.0.1/x'],
    ['-(W|R)\\s?(\\s|"|\')([0-9a-fA-F]{2}\\s?){2,20}(\\s|"|\')', '-W "0a ff 10"'],
    ['-k\\s\\w{1,64}(?:\\s?(?:-p|-s))?', 'svchost -k netsvcs -p'],
  ])('runs %s', (pattern, text) => {
    const set = load(pattern);
    expect(set.problems).toEqual([]);
    expect(set.match({ A: text })).toHaveLength(1);
    expect(set.match({ A: 'nothing' })).toHaveLength(0);
  });

  it.each(['(a+)+$', '(a*)*b', '(?:.*\\)){1,}x', '(\\w+\\s?)*$', '((a+){2})+', '(a{1,5}){1,200}', '(a+){26}', '(a+){2,}'])('still refuses %s', (pattern) => {
    expect(load(pattern).problems.map((p) => p.code)).toEqual(['unsafe_regex']);
    expect(SigmaFieldMatcher.match('a'.repeat(40) + '!', pattern, { modifier: 're' })).toBe(false);
  });

  it('gives up in time on the worst texts for the ones it lets through', () => {
    const started = performance.now();
    load('-(W|R)\\s?(\\s|"|\')([0-9a-fA-F]{2}\\s?){2,20}(\\s|"|\')').match({ A: '-W "' + 'aa '.repeat(20_000) });
    load('(\\s*\\d{1,3}\\s*,){2}').match({ A: ' '.repeat(3000) + '1'.repeat(3000) });
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
