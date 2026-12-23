import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from './cli.js';

const RULE = 'title: "A <b> & \\"c\\""\nid: r1\nlogsource: { product: any }\ndetection:\n  sel: { a: 1 }\n  condition: sel\n';
let dir: string;
let out: string;
let err: string;
const run = (...args: string[]) => {
  out = err = '';
  return main(args, { cwd: dir, out: (t) => (out += t), err: (t) => (err += t) });
};
const put = (path: string, text: string) => {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), text);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sigma-cli-'));
  put('rules/deep/a.yml', RULE);
  put('rules/deep/a.test.yml', 'match:\n  - a: 1\nno_match:\n  - a: 2\n');
  put('rules/readme.md', 'not a rule');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the test command', () => {
  it('checks a folder and says so', () => {
    expect(run('test', 'rules')).toBe(0);
    expect(out).toContain('1 rule, 2 cases, all passed');
    expect(err).toBe('');
  });

  it('exits with 1 when a case fails, and shows which', () => {
    put('rules/deep/a.test.yml', 'match:\n  - a: 5\n');
    expect(run('test', 'rules')).toBe(1);
    expect(out).toContain('rules/deep/a.yml');
    expect(out).toContain('match 1 did not match: "sel" is false (a wants 1, the event has 5)');
    expect(out).toContain('1 rule, 1 case, 1 failed');
  });

  it('writes JSON and JUnit, to a file when asked', () => {
    put('rules/deep/a.test.yml', 'match:\n  - a: 1\n  - a: 5\n');
    expect(run('test', 'rules', '--format', 'json')).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ ok: false, rules: 1, cases: 2, failed: 1 });
    expect(run('test', 'rules', '--format=junit', '--output', 'report.xml')).toBe(1);
    const xml = readFileSync(join(dir, 'report.xml'), 'utf8');
    expect(xml).toContain('<testsuites tests="2" failures="1">');
    expect(xml).toContain('A &lt;b&gt; &amp; &quot;c&quot;');
    expect(xml.match(/<failure /g)).toHaveLength(1);
    expect(out).toContain('1 rule, 2 cases, 1 failed');
  });

  it('reads fields under other names', () => {
    put('fields.yml', 'a: x.y\n');
    put('rules/deep/a.test.yml', 'match:\n  - x: { y: 1 }\n');
    expect(run('test', 'rules', '--fields', 'fields.yml')).toBe(0);
  });

  it('exits with 2 when it is used wrongly or finds nothing', () => {
    put('empty/readme.md', '');
    for (const args of [[], ['test'], ['nope'], ['test', 'missing'], ['test', 'empty'], ['test', 'rules', '--nope'], ['test', 'rules', '--format', 'pdf'], ['test', 'rules', '--format']]) {
      expect(run(...args), args.join(' ')).toBe(2);
      expect(err).not.toBe('');
    }
  });

  it('has a help and a version', () => {
    expect(run('--help')).toBe(0);
    expect(out).toContain('test <file or folder>');
    expect(run('--version')).toBe(0);
    expect(out).toMatch(/^\d+\.\d+\.\d+/);
  });
});
