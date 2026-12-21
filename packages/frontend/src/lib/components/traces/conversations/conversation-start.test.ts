import { describe, expect, it } from 'vitest';
import { fromStart, rememberStarts } from './conversation-start';

const at = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();

describe('fromStart', () => {
  it('starts from the conversation the list showed and keeps the end of the range', () => {
    rememberStarts(at(1), [{ id: 'c1', firstAt: at(10), projectIds: ['p1'] }]);
    expect(fromStart(['p1'], 'c1', { from: at(2), to: at(20) })).toEqual({ from: at(10), to: at(20) });
  });

  it('keeps the range when it starts before the list did', () => {
    rememberStarts(at(5), [{ id: 'c2', firstAt: at(10), projectIds: ['p1'] }]);
    expect(fromStart(['p1'], 'c2', { from: at(1), to: at(20) })).toEqual({ from: at(1), to: at(20) });
  });

  it('keeps a range the conversation does not start in, and unknown conversations', () => {
    rememberStarts(at(1), [{ id: 'c3', firstAt: at(10), projectIds: ['p1'] }]);
    expect(fromStart(['p1'], 'c3', { from: at(12), to: at(20) }).from).toBe(at(12));
    expect(fromStart(['p1'], 'c3', { from: at(2), to: at(8) }).from).toBe(at(2));
    expect(fromStart(['p1'], 'unknown', { from: at(2), to: at(20) }).from).toBe(at(2));
  });

  it('keys the start on the projects the conversation spans, in any order', () => {
    rememberStarts(at(1), [{ id: 'c4', firstAt: at(10), projectIds: ['p2', 'p1'] }]);
    expect(fromStart(['p1', 'p2'], 'c4', { from: at(2), to: at(20) }).from).toBe(at(10));
    // The same id read over other projects is another conversation.
    expect(fromStart(['p3'], 'c4', { from: at(2), to: at(20) }).from).toBe(at(2));
    expect(fromStart(['p1'], 'c4', { from: at(2), to: at(20) }).from).toBe(at(2));
  });
});
