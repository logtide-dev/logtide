import { afterEach, describe, expect, it, vi } from 'vitest';
import { takePatternTurn } from './mcp-limit.js';

describe('takePatternTurn', () => {
  afterEach(() => vi.useRealTimers());

  it('lets a credential run one call at a time', () => {
    const release = takePatternTurn('a')!;
    expect(takePatternTurn('a')).toBeNull();
    const other = takePatternTurn('b')!;
    release();
    other();
    takePatternTurn('a')!();
  });

  it('allows six calls a minute to each', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 6; i++) takePatternTurn('c')!();
    expect(takePatternTurn('c')).toBeNull();
    takePatternTurn('d')!();
    vi.advanceTimersByTime(60_001);
    takePatternTurn('c')!();
  });
});
