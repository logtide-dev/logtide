import { describe, expect, it } from 'vitest';
import { checkRules } from './check.js';

const RULE = `title: Encoded PowerShell
id: r1
logsource: { product: windows }
detection:
  sel:
    CommandLine|contains: ' -enc'
  filter:
    User: SYSTEM
  condition: sel and not filter
`;
const file = (path: string, text: string) => ({ path, text });
const CASES = `match:
  - CommandLine: powershell -enc AAAA
no_match:
  - CommandLine: powershell -enc AAAA
    User: SYSTEM
  - CommandLine: notepad
`;

describe('checkRules', () => {
  it('runs the cases next to a rule', () => {
    const report = checkRules([file('a/enc.yml', RULE), file('a/enc.test.yml', CASES)]);
    expect(report).toMatchObject({ ok: true, rules: 1, cases: 3, failed: 0, untested: 0, problems: [] });
    expect(report.files).toMatchObject([
      { path: 'a/enc.yml', rules: [{ id: 'r1', title: 'Encoded PowerShell', cases: [{ name: 'match 1', ok: true }, { name: 'no_match 1', ok: true }, { name: 'no_match 2', ok: true }] }] },
    ]);
  });

  it('says why a case fails', () => {
    const report = checkRules([
      file('enc.yml', RULE),
      file('enc.test.yml', 'match:\n  - CommandLine: notepad\n  - Other: 1\n  - { CommandLine: x -enc, User: SYSTEM }\nno_match:\n  - CommandLine: x -enc y\n'),
    ]);
    expect(report).toMatchObject({ ok: false, cases: 4, failed: 4 });
    expect(report.files[0].rules[0].cases.map((c) => c.reason)).toEqual([
      'did not match: "sel" is false (CommandLine|contains wants " -enc", the event has "notepad")',
      'did not match: "sel" is false (CommandLine|contains wants " -enc", the event has no CommandLine)',
      'did not match: "sel" is true, "filter" is true (User)',
      'matched on CommandLine',
    ]);
  });

  it('counts rules without cases, and fails them only when asked', () => {
    expect(checkRules([file('enc.yml', RULE)])).toMatchObject({ ok: true, untested: 1 });
    expect(checkRules([file('enc.yml', RULE)], { requireCases: true })).toMatchObject({ ok: false, untested: 1 });
  });

  it('fails on rules it cannot evaluate, unless they are allowed', () => {
    const odd = RULE.replace('contains', 'nope').replace('r1', 'r2');
    const files = [file('enc.yml', RULE), file('odd.yml', odd), file('bad.yml', 'title: [x')];
    expect(checkRules(files).problems.map((p) => [p.path, p.code])).toEqual([['odd.yml', 'unknown_modifier'], ['bad.yml', 'invalid_yaml']]);
    expect(checkRules(files.slice(0, 2)).ok).toBe(false);
    expect(checkRules(files.slice(0, 2), { allowUnsupported: true })).toMatchObject({ ok: true, unsupported: 1 });
    // a broken file is never fine
    expect(checkRules(files, { allowUnsupported: true }).ok).toBe(false);
  });

  it('never leaves cases out in silence', () => {
    const codes = (cases: string, rules = RULE) =>
      checkRules([file('enc.yml', rules), file('enc.test.yml', cases)]).problems.map((p) => p.code);
    expect(codes('nomatch:\n  - a: 1\n')).toEqual(['invalid_cases']);
    expect(codes('match: hello\n')).toEqual(['invalid_cases']);
    expect(codes('match:\n  - hello\n')).toEqual(['invalid_cases']);
    expect(codes('')).toEqual(['invalid_cases']);
    expect(codes('rules:\n  other:\n    match:\n      - a: 1\n')).toEqual(['invalid_cases']);
    expect(codes(CASES, `${RULE}---\n${RULE.replace('r1', 'r2')}`)).toEqual(['invalid_cases']);
    expect(checkRules([file('gone.test.yml', CASES)]).problems).toMatchObject([{ path: 'gone.test.yml', code: 'cases_without_rule' }]);
  });

  it('takes cases by rule id for files with several rules', () => {
    const report = checkRules([
      file('two.yml', `${RULE}---\n${RULE.replace('r1', 'r2')}`),
      file('two.test.json', JSON.stringify({ rules: { r2: { match: [{ CommandLine: 'x -enc' }] } } })),
    ]);
    expect(report).toMatchObject({ ok: true, rules: 2, cases: 1, untested: 1 });
  });

  it('finds the same id in two files', () => {
    expect(checkRules([file('a.yml', RULE), file('b.yml', RULE)]).problems).toMatchObject([
      { path: 'b.yml', code: 'duplicate_id', message: 'The id r1 is also used in a.yml' },
    ]);
  });

  it('reads times in the cases as text, as they are in a log', () => {
    const rule = RULE.replace('CommandLine|contains: \' -enc\'', "time|startswith: '2026-12-23T10'");
    expect(checkRules([file('t.yml', rule), file('t.test.yml', 'match:\n  - time: 2026-12-23T10:00:00Z\n')]).ok).toBe(true);
  });

  it('fails a case that could not be decided in time', () => {
    const rule = RULE.replace("CommandLine|contains: ' -enc'", () => "CommandLine|re: '^(k|kk)+$'");
    const report = checkRules([file('s.yml', rule), file('s.test.yml', `no_match:\n  - CommandLine: ${'k'.repeat(40)}!\n`)]);
    expect(report.files[0].rules[0].cases[0]).toMatchObject({ ok: false, reason: expect.stringContaining('could not be decided') });
  });

  describe('correlations', () => {
    const BRUTE = `title: Brute force
id: brute
correlation: { type: event_count, rules: [r1], group-by: [host], timespan: 5m, condition: { gte: 3 } }
`;
    const event = (time?: string, host = 'a') => ({ CommandLine: 'x -enc', host, ...(time ? { timestamp: time } : {}) });
    const cases = (value: unknown) => file('b/brute.test.json', JSON.stringify(value));
    const files = [file('b/brute.yml', BRUTE), file('a/enc.yml', RULE)];

    it('are tried on sequences of events, with rules from any file', () => {
      const report = checkRules([
        ...files,
        cases({
          // without a time, each event happens together with the one before
          match: [[event(), event(), event()], [event('2026-12-24T10:00:00Z'), event('2026-12-24T10:01:00Z'), event()]],
          no_match: [[event(), event()], [event(), event(undefined, 'b'), event()], [event('2026-12-24T10:00:00Z'), event(), event('2026-12-24T10:06:00Z')]],
        }),
      ]);
      expect(report).toMatchObject({ ok: true, rules: 2, cases: 5, problems: [] });
    });

    it('say why they fail', () => {
      const report = checkRules([...files, cases({ match: [[event(), event()]], no_match: [[event(), event(), event()]] })]);
      expect(report.files.find((f) => f.path === 'b/brute.yml')!.rules[0].cases.map((c) => c.reason)).toEqual([
        'did not fire on these 2 events: r1 matched 2 of them',
        'fired on event 3, with host "a"',
      ]);
    });

    it('read the time from another field when told', () => {
      const at = (when: string) => ({ ...event(), when });
      const sequence = [at('2026-12-24T10:00:00Z'), at('2026-12-24T10:01:00Z'), at('2026-12-24T10:09:00Z')];
      expect(checkRules([...files, cases({ no_match: [sequence] })], { time: 'when' }).ok).toBe(true);
      expect(checkRules([...files, cases({ no_match: [sequence] })]).ok).toBe(false);
    });

    it('refuse cases of the wrong kind and times that cannot be read', () => {
      const codes = (files: { path: string; text: string }[]) => checkRules(files).problems.map((p) => p.code);
      expect(codes([...files, cases({ match: [event()] })])).toEqual(['invalid_cases']);
      expect(codes([...files, cases({ match: [[]] })])).toEqual(['invalid_cases']);
      expect(codes([...files, cases({ match: [[event('soon')]] })])).toEqual(['invalid_cases']);
      expect(codes([file('enc.yml', RULE), file('enc.test.json', JSON.stringify({ match: [[event()]] }))])).toEqual(['invalid_cases']);
    });
  });
});
