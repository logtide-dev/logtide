import { describe, expect, it } from 'vitest';
import { boundedRegexCompiles, boundedRegexTest, isRegexPoisoned, resetRegexGuard } from './regex-guard.js';

describe('hostile regular expressions', () => {
  it('stops a backtracking regex and says it is blocked for that scope', () => {
    resetRegexGuard();
    const value = 'a'.repeat(40) + 'b';
    boundedRegexCompiles('ok', ''); // worker already started
    const started = Date.now();
    expect(boundedRegexTest('(a|aa)+$', '', value, 100, 'org-1')).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(isRegexPoisoned('(a|aa)+$', '', 'org-1', value)).toBe(true);
    expect(isRegexPoisoned('(a|aa)+$', '', 'org-2', value)).toBe(false);
  });
});
