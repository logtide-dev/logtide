/** Group members: the same answers as a wildcard expression, in bounded time. */
import { describe, expect, it } from 'vitest';
import { compileMembers } from '../../../../modules/siem/risk/score.js';
import { userKey } from '../../../../modules/siem/detectors/travel/places.js';
import type { EntityType } from '../../../../modules/siem/risk/types.js';

/** What the matcher must agree with, for the few wildcards it is safe with. */
function byExpression(type: EntityType, value: string, member: string): boolean {
  const normal = (s: string) => (type === 'user' ? userKey(s) : s.trim().toLowerCase());
  const pattern = normal(member)
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${pattern}$`).test(normal(value));
}

describe('group members', () => {
  it('matches what the expression matched, up to two wildcards', () => {
    let state = 7;
    const next = (n: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * n);
    };
    // Few letters, so that pieces often repeat and overlap.
    const letters = ['a', 'a', 'b', 'A', '-', '.', '@', '\\', ' ', '(', '+'];
    const word = (max: number) => Array.from({ length: next(max) }, () => letters[next(letters.length)]).join('');
    let matched = 0;
    for (let i = 0; i < 30_000; i++) {
      const type = (['host', 'user', 'ip'] as const)[next(3)];
      const member = Array.from({ length: 2 + next(2) }, () => word(3)).join('*');
      const value = word(9);
      const expected = byExpression(type, value, member);
      if (expected) matched++;
      expect([type, member, value, compileMembers(type, [member])(value)]).toEqual([type, member, value, expected]);
    }
    expect(matched).toBeGreaterThan(1_000);
  });

  it('matches exact names and address ranges', () => {
    expect(compileMembers('host', ['Web-1'])('web-1')).toBe(true);
    expect(compileMembers('user', ['Mario'])('mario')).toBe(false);
    expect(compileMembers('ip', ['10.0.0.0/8', '81.2.*'])('10.1.2.3')).toBe(true);
    expect(compileMembers('ip', ['10.0.0.0/8', '81.2.*'])('81.2.69.160')).toBe(true);
    expect(compileMembers('ip', ['10.0.0.0/8'])('81.2.69.160')).toBe(false);
  });

  it('takes no time to speak of, whatever the pattern', () => {
    const matches = compileMembers('host', [`${'a*'.repeat(150)}b`, `*${'a'.repeat(100)}*`.repeat(1)]);
    const value = 'a'.repeat(299);
    const start = performance.now();
    for (let i = 0; i < 200; i++) matches(value);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
