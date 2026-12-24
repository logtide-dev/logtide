import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { build } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';
import * as node from './index.js';

type Engine = typeof node;
const root = fileURLToPath(new URL('..', import.meta.url));
let code = '';
let browser: Engine;

beforeAll(async () => {
  // What a bundler does with the package, reading the sources instead of dist.
  const { browser: swaps } = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')) as { browser: Record<string, string> };
  const source = (path: string) => path.replace('./dist/', `${root}/src/`).replace(/\.js$/, '.ts').replaceAll('\\', '/');
  const swapped = new Map(Object.entries(swaps).map(([from, to]) => [source(from).split('/').pop()!, source(to)]));
  const result = await build({
    entryPoints: [`${root}/src/index.ts`],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'sigma',
    platform: 'browser',
    logLevel: 'silent',
    plugins: [
      {
        name: 'browser-field',
        setup: (b) => {
          b.onResolve({ filter: /^\.\/.*\.js$/ }, ({ path }) => {
            const to = swapped.get(path.slice(2).replace(/\.js$/, '.ts'));
            return to ? { path: to } : undefined;
          });
        },
      },
    ],
  });
  code = result.outputFiles[0].text;
  // Only what a page has: no Buffer, no process, no require.
  const context = createContext({ TextEncoder, TextDecoder, btoa, crypto, performance });
  browser = runInContext(`${code}; sigma`, context) as Engine;
});

const rule = (id: string, detection: string) => `title: ${id}\nid: ${id}\nlogsource: { product: test }\ndetection:\n${detection}\n`;
const RULES = [
  rule('contains', "  s: { CommandLine|contains: ' -enc ' }\n  condition: s"),
  rule('filtered', '  s: { Image|endswith: \\powershell.exe }\n  f: { User: SYSTEM }\n  condition: s and not f'),
  rule('cidr', "  s: { ip|cidr: ['10.0.0.0/8', 'fe80::/10'] }\n  condition: s"),
  rule('base64', '  s: { CommandLine|wide|base64offset|contains: Invoke-Expression }\n  condition: s'),
  rule('regex', "  s: { CommandLine|re: '^\\w+ \\w+ \\d$' }\n  condition: s"),
  rule('windash', "  s: { CommandLine|windash|contains: ' -s ' }\n  condition: s"),
  rule('broken', "  s: { a|re: '(' }\n  condition: s"),
];
const wide = Buffer.from('xInvoke-Expression', 'utf16le').toString('base64');
const EVENTS = [
  { CommandLine: 'powershell -enc AAAA', Image: 'C:\\x\\powershell.exe', User: 'bob' },
  { CommandLine: 'a b 1', Image: 'C:\\x\\powershell.exe', User: 'SYSTEM', ip: '10.1.2.3' },
  { CommandLine: `x ${wide}`, ip: 'fe80::1%eth0' },
  { CommandLine: 'x /s y', ip: '192.168.0.1' },
  {},
];
const answers = (engine: Engine) => {
  const set = engine.loadRules(RULES);
  return JSON.parse(
    JSON.stringify({
      problems: set.problems,
      events: EVENTS.map((event) => ({
        matches: set.match(event).map((m) => [m.rule.id, m.matchedFields]),
        explained: set.rules.map((r) => set.explain(event, r.id!)),
      })),
    })
  );
};

describe('in a browser', () => {
  it('uses nothing that only Node has', () => {
    expect(code.match(/["']node:|\bBuffer\.(from|alloc|byteLength|concat)|new SharedArrayBuffer|worker_threads/)).toBeNull();
  });

  it('gives the same answers as in Node', () => {
    const expected = answers(node);
    expect(expected.events.map((e: { matches: unknown[] }) => e.matches.length)).toEqual([2, 2, 2, 1, 0]);
    expect(answers(browser)).toEqual(expected);
  });

  it('drops the answer of a regular expression that took too long', () => {
    const set = browser.loadRules(rule('slow', "  s: { a|re: '(a|aa)+$' }\n  condition: s"));
    const { matches, undecided } = set.evaluate({ a: `${'a'.repeat(32)}!` });
    expect(matches).toEqual([]);
    expect(undecided).toHaveLength(1);
    // Skipped from now on, so the page does not wait again.
    const start = performance.now();
    set.evaluate({ a: `${'a'.repeat(32)}!` });
    expect(performance.now() - start).toBeLessThan(50);
  });

  it('counts sequences too', () => {
    const run = (engine: Engine) => {
      const set = engine.loadRules(
        `${rule('fail', '  s: { a: 1 }\n  condition: s')}---\ntitle: many\ncorrelation: { type: event_count, rules: [fail], group-by: [ip], timespan: 5m, condition: { gte: 2 } }\n`
      );
      const c = set.correlate({ time: 't' });
      return [1_750_000_000, 1_750_000_060].map((t) => c.push({ a: 1, ip: 'x', t }).correlations.length);
    };
    expect(run(node)).toEqual([0, 1]);
    expect(run(browser)).toEqual([0, 1]);
  });
});
