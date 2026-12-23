import { describe, it, expect } from 'vitest';
import { glance } from './glance';
import { ruleName } from './rule-name';
import { noticeOptions, noticePace } from './notice-time';
import { whoIsTold } from './who-is-told';
import { testLine } from './test-figures';

describe('a rule at a glance', () => {
  it('says what a simple rule searches, and how many values are left out', () => {
    const values = ['too many attempts', 'account locked', 'a', 'b', 'c', 'd'];
    expect(glance({ selection: { 'message|contains': values }, condition: 'selection' })).toEqual([
      { field: 'message', how: 'contains one of:', values: ['too many attempts', 'account locked'], more: 4 },
    ]);
    expect(glance({ s: { user: 'root', 'cmd|contains|all': ['-e', 'sh'] }, condition: 's' })).toEqual([
      { field: 'user', how: 'is', values: ['root'], more: 0 },
      { field: 'cmd', how: 'contains all of:', values: ['-e', 'sh'], more: 0 },
    ]);
  });

  it('does not shorten what a sentence would get wrong', () => {
    expect(glance({ a: { x: 1 }, b: { y: 2 }, condition: 'a and not b' })).toBeNull();
    expect(glance({ a: [{ x: 1 }, { y: 2 }], condition: 'a' })).toBeNull();
    expect(glance({ a: { x: 1 }, condition: 'a', timeframe: '5m' })).toBeNull();
    expect(glance({ a: { w: 1, x: 1, y: 1, z: 1 }, condition: 'a' })).toBeNull();
    expect(glance(null)).toBeNull();
  });

  it('takes the pack out of the name, only for a rule of a pack', () => {
    expect(ruleName({ title: '[Auth & Security Pack] Brute Force', source: 'pack' })).toEqual({ name: 'Brute Force', pack: 'Auth & Security Pack' });
    expect(ruleName({ title: '[prod] Mine', source: 'custom' })).toEqual({ name: '[prod] Mine', pack: null });
  });

  it('puts the time between notices in words, also one that is not a usual one', () => {
    expect([null, 0, 90, 3600].map(noticePace)).toEqual(['at most every 5 minutes', 'every time', 'at most every 90 seconds', 'at most every hour']);
    expect(noticeOptions(90)).toContainEqual({ value: '90', label: '90 seconds' });
    expect(noticeOptions(null)[0]).toEqual({ value: '', label: 'Default (5 minutes)' });
  });

  it('says who is told', () => {
    const ops = { id: 'c', name: 'Ops', type: 'slack' };
    const to = (destinations: unknown[], fallback: boolean) => whoIsTold({ destinations, fallback } as never, false);
    expect(to([], true)).toBe('Owners and admins by email');
    expect(to([ops], false)).toBe('Ops (slack)');
    expect(to([ops], true)).toBe('Ops (slack), and owners and admins by email');
    expect(to([], false)).toBe('Nobody');
    expect(whoIsTold(null, false)).toBe('Checking who is told');
  });

  it('says in a line what a rule did in test', () => {
    const summary = { state: 'test', since: '2026-12-20T00:00:00Z', detections: 4, incidents: 2, incidentsAtLeast: false, services: [{ service: 'nginx', detections: 4 }] };
    const now = Date.parse('2026-12-23T00:00:00Z');
    expect(testLine(summary as never, now)).toBe('In test for 3 days: 4 matches in nginx (4). 2 incidents would have been opened.');
    expect(testLine({ ...summary, detections: 0, services: [] } as never, now)).toBe('In test for 3 days: no match yet.');
  });
});
