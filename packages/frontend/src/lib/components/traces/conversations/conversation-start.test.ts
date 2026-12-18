import { describe, expect, it } from 'vitest';
import { fromStart, rememberStarts } from './conversation-start';

const at = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();

describe('fromStart', () => {
  it('starts from the conversation the list showed and keeps the end of the range', () => {
    rememberStarts('p1', at(1), [{ id: 'c1', firstAt: at(10) }]);
    expect(fromStart('p1', 'c1', { from: at(2), to: at(20) })).toEqual({ from: at(10), to: at(20) });
  });

  it('keeps the range when it starts before the list did', () => {
    rememberStarts('p1', at(5), [{ id: 'c2', firstAt: at(10) }]);
    expect(fromStart('p1', 'c2', { from: at(1), to: at(20) })).toEqual({ from: at(1), to: at(20) });
  });

  it('keeps a range the conversation does not start in, and unknown conversations', () => {
    rememberStarts('p1', at(1), [{ id: 'c3', firstAt: at(10) }]);
    expect(fromStart('p1', 'c3', { from: at(12), to: at(20) }).from).toBe(at(12));
    expect(fromStart('p1', 'c3', { from: at(2), to: at(8) }).from).toBe(at(2));
    expect(fromStart('p2', 'c3', { from: at(2), to: at(20) }).from).toBe(at(2));
  });
});
