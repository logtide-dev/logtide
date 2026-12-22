// The structure of every query that parsed before groups and regex existed,
// captured from that parser into compat-corpus.json. Saved searches and alerts
// depend on it: never regenerate the fixture to make this pass.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseLogQuery } from './parser.js';
import type { ParseLogQueryResult } from './types.js';

const entries = JSON.parse(readFileSync(new URL('./compat-corpus.json', import.meta.url), 'utf8')) as {
  q: string;
  r: ParseLogQueryResult;
}[];

describe('queries written before groups and regex', () => {
  it('has a corpus of at least 300', () => {
    expect(entries.filter((e) => e.r.ok).length).toBeGreaterThan(300);
  });

  it('parse into the identical structure', () => {
    const changed = entries.filter((e) => e.r.ok && JSON.stringify(parseLogQuery(e.q)) !== JSON.stringify(e.r));
    expect(changed.map((e) => e.q)).toEqual([]);
  });

  it('stay errors, unless they use a parenthesis as a group or a regex', () => {
    const newSyntax = /(^|\s|\(|(^|\s|\()-)(\(|~i?\()|:~i?\(/;
    const nowValid = entries.filter((e) => !e.r.ok && parseLogQuery(e.q).ok).map((e) => e.q);
    expect(nowValid.filter((q) => !newSyntax.test(q))).toEqual([]);
  });
});
