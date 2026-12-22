import { describe, it, expect } from 'vitest';
import { RULE_AUTHOR_MAX, ruleAuthor } from './rule-author.js';

describe('ruleAuthor', () => {
  it('is null without an author', () => {
    for (const none of [null, undefined, '', '   ', 7]) expect(ruleAuthor(none)).toBeNull();
  });

  it('is one line, without direction overrides', () => {
    expect(ruleAuthor(' Florian Roth,\n\tothers\u202e ')).toBe('Florian Roth, others');
  });

  it('is capped', () => {
    expect([...ruleAuthor('é'.repeat(5_000))!]).toHaveLength(RULE_AUTHOR_MAX);
  });
});
