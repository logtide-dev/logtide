import { describe, it, expect } from 'vitest';
import { changedParts, lineDiff, MAX_DIFF_LINES } from './diff';
import { countSummary, whyWaiting } from './source-text';

const before = 'title: Scanner\nlevel: medium\ndetection:\n  selection:\n    a: 1\n  condition: selection\n';
const after = 'title: Scanner\nlevel: high\ndetection:\n  selection:\n    a: 2\n  condition: selection\n';

describe('rule difference', () => {
  it('marks what went and what came', () => {
    const diff = lineDiff(before, after)!;
    expect(diff.filter((l) => l.kind === 'removed').map((l) => l.text)).toEqual(['level: medium', '    a: 1']);
    expect(diff.filter((l) => l.kind === 'added').map((l) => l.text)).toEqual(['level: high', '    a: 2']);
  });

  it('says what changed in words', () => {
    expect(changedParts(before, after)).toEqual(['severity from medium to high', 'what it looks for']);
    expect(changedParts(before, before)).toEqual([]);
  });

  it('gives up on texts too long to compare', () => {
    expect(lineDiff('a\n'.repeat(MAX_DIFF_LINES + 1), 'a\n')).toBeNull();
  });
});

describe('why changes wait', () => {
  const source = { updateMode: 'auto' as const, rules: { total: 40, running: 40, removed: 0 } };

  it('explains a large removal', () => {
    const text = whyWaiting(source, { removed: 30 });
    expect(text).toContain('switch off 30 rules');
    expect(text).toContain('wrong branch');
  });

  it('does not alarm about a plain review', () => {
    expect(whyWaiting({ ...source, updateMode: 'review' }, { removed: 1 })).toBe(
      'Nothing has changed yet: this source is set to review changes first.',
    );
  });

  it('counts in plain words', () => {
    expect(countSummary({ added: 2, changed: 1, removed: 0, invalid: 0 })).toBe('2 new rules, 1 rule changes');
  });
});
