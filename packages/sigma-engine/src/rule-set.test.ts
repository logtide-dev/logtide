import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadRules } from './index.js';

const rule = (detection: string, head = 'title: Encoded PowerShell\nid: r1\nlevel: high') =>
  `${head}\nlogsource:\n  product: windows\ndetection:\n${detection}\n`;
const ENCODED = rule("  sel:\n    CommandLine|contains: ' -enc'\n    Image|endswith: '\\powershell.exe'\n  filter:\n    User: SYSTEM\n  condition: sel and not filter");
const event = { CommandLine: 'powershell -enc AAAA', Image: 'C:\\Windows\\powershell.exe', User: 'bob', Other: 1 };

afterEach(() => vi.restoreAllMocks());

describe('loadRules', () => {
  it('matches an event and says which fields did it', () => {
    const rules = loadRules(ENCODED);
    expect(rules.problems).toEqual([]);
    const hits = rules.match(event);
    expect(hits.map((h) => [h.rule.id, h.rule.title, h.rule.level])).toEqual([['r1', 'Encoded PowerShell', 'high']]);
    expect(hits[0].matchedFields).toEqual({ CommandLine: event.CommandLine, Image: event.Image });
    expect(rules.match({ ...event, User: 'system' })).toEqual([]);
  });

  it('reads several rules from one text, a list of texts, and files with only comments', () => {
    const second = rule('  sel:\n    a: 1\n  condition: sel', 'title: Second\nid: r2');
    expect(loadRules(`---\n${ENCODED}---\n${second}`).rules.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(loadRules([ENCODED, '# nothing here\n', second]).rules.map((r) => r.id)).toEqual(['r1', 'r2']);
  });

  it('reports what it cannot evaluate and keeps the good rules', () => {
    const rules = loadRules([
      ENCODED,
      'title: [broken',
      'title: No detection\nlogsource: {product: any}',
      rule('  sel:\n    a|nope: x\n  condition: sel', 'title: Odd\nid: r3'),
      ENCODED,
    ]);
    expect(rules.rules.map((r) => r.id)).toEqual(['r1']);
    expect(rules.problems.map((p) => [p.source, p.ruleId, p.code])).toEqual([
      [1, undefined, 'invalid_yaml'],
      [2, undefined, 'invalid_rule'],
      [3, 'r3', 'unknown_modifier'],
      [4, 'r1', 'duplicate_id'],
    ]);
    expect(rules.problems[2].ruleTitle).toBe('Odd');
  });

  it('warns about a value that ends in a literal asterisk, and still evaluates the rule', () => {
    const rules = loadRules(rule("  sel:\n    Image: 'C:\\Users\\*'\n  condition: sel"));
    expect(rules.problems).toEqual([]);
    expect(rules.rules).toHaveLength(1);
    expect(rules.warnings).toHaveLength(1);
    expect(rules.warnings[0]).toMatchObject({ source: 0, ruleId: 'r1', code: 'value_warning' });
  });

  it('reads fields under the names of the caller', () => {
    const rules = loadRules(ENCODED, { fields: { CommandLine: 'process.command_line', Image: 'process.executable' } });
    const ecs = { process: { command_line: event.CommandLine, executable: event.Image } };
    expect(rules.match(ecs)[0].matchedFields).toEqual({
      'process.command_line': event.CommandLine,
      'process.executable': event.Image,
    });
    expect(rules.match(event)).toEqual([]);
  });

  it('refuses a mapping that would make one condition replace another', () => {
    const rules = loadRules(rule('  sel:\n    a: 1\n    b: 2\n  condition: sel'), { fields: { a: 'x', b: 'x' } });
    expect(rules.rules).toEqual([]);
    expect(rules.problems[0]).toMatchObject({ ruleId: 'r1', code: 'field_collision' });
  });

  it('sees an event that changed since the last call', () => {
    const rules = loadRules(ENCODED);
    const changing = { ...event };
    expect(rules.match(changing)).toHaveLength(1);
    changing.CommandLine = 'notepad';
    expect(rules.match(changing)).toEqual([]);
  });

  it('refuses something that is not an event', () => {
    const rules = loadRules(ENCODED);
    for (const bad of [null, 'text', 3, [event]]) expect(() => rules.match(bad as never)).toThrow(TypeError);
  });

  it('writes nothing to the console', () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const rules = loadRules([ENCODED, 'title: [broken', rule('  sel:\n    a|nope: x\n  condition: sel')]);
    rules.match(event);
    rules.explain(event, 'r1');
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

describe('a rule that cannot be decided in time', () => {
  const slow = (pattern: string) => rule(`  sel:\n    a|re: '${pattern}'\n  condition: sel`, 'title: Slow\nid: slow');
  const hostile = { a: 'c'.repeat(40) + '!' };

  it('is told apart from a rule that does not match', () => {
    const rules = loadRules([slow('^(c|cc)+$'), ENCODED]);
    const result = rules.evaluate({ ...event, ...hostile });
    expect(result.matches.map((m) => m.rule.id)).toEqual(['r1']);
    expect(result.undecided.map((u) => u.rule.id)).toEqual(['slow']);
    expect(result.undecided[0].reason).toContain('regular expression');
    expect(rules.evaluate({ a: 'b' })).toEqual({ matches: [], undecided: [] });
    expect(rules.explain(hostile, 'slow').outcome).toBe('undecided');
  });

  it('does not block the same expression in another set of rules', () => {
    const first = loadRules(slow('^(d|dd)+$'));
    const second = loadRules(slow('^(d|dd)+$'));
    expect(first.evaluate({ a: 'd'.repeat(40) + '!' }).undecided).toHaveLength(1);
    expect(second.match({ a: 'd'.repeat(24) })).toHaveLength(1);
  });
});

describe('explain', () => {
  it('shows the outcome of the condition, the selections and the fields', () => {
    const rules = loadRules(ENCODED);
    const why = rules.explain({ ...event, User: 'SYSTEM' }, 'r1');
    expect(why).toMatchObject({
      outcome: 'no_match',
      conditions: [{ condition: 'sel and not filter', result: false }],
      selections: [
        {
          name: 'sel',
          result: true,
          items: [
            {
              result: true,
              fields: [
                { key: 'CommandLine|contains', field: 'CommandLine', expected: ' -enc', present: true, value: event.CommandLine, result: true },
                { key: 'Image|endswith', field: 'Image', present: true, result: true },
              ],
            },
          ],
        },
        { name: 'filter', result: true, items: [{ fields: [{ key: 'User', expected: 'SYSTEM', value: 'SYSTEM', result: true }] }] },
      ],
    });
  });

  it('says when a field is missing, and handles keywords and lists of maps', () => {
    const rules = loadRules(rule('  words:\n    - mimikatz\n    - sekurlsa\n  maps:\n    - a: 1\n    - b: 2\n  condition: words or maps'));
    const why = rules.explain({ b: 2, text: 'nothing' }, 'r1');
    expect(why.outcome).toBe('match');
    expect(why.selections[0]).toMatchObject({ name: 'words', result: false, items: [{ keywords: ['mimikatz', 'sekurlsa'], result: false }] });
    expect(why.selections[1].items).toMatchObject([
      { result: false, fields: [{ field: 'a', present: false, result: false }] },
      { result: true, fields: [{ field: 'b', present: true, value: 2, result: true }] },
    ]);
    expect(rules.match({ b: 2, a: 5 })[0].matchedFields).toEqual({ b: 2 });
  });

  it('fails for a rule that is not loaded', () => {
    expect(() => loadRules(ENCODED).explain(event, 'other')).toThrow('No rule with id "other" is loaded');
  });
});
