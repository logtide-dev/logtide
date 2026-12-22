import { describe, expect, it } from 'vitest';
import type { Severity } from '@logtide/shared';
import { countWouldBeIncidents, type TestDetectionRow } from '../../../modules/sigma/would-be-incidents.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.UTC(2026, 11, 1);

const at = (ms: number, severity: Severity, key = 'ip:203.0.113.1', projectId = 'p1'): TestDetectionRow => ({
  time: new Date(T0 + ms), severity, groupingKey: key, projectId,
});

describe('countWouldBeIncidents', () => {
  it('one critical opens, the next from the same attacker joins', () => {
    expect(countWouldBeIncidents([at(0, 'critical'), at(HOUR, 'critical'), at(20 * HOUR, 'critical')])).toBe(1);
  });

  it('a day of silence, or a week of age, starts another', () => {
    expect(countWouldBeIncidents([at(0, 'critical'), at(25 * HOUR, 'critical')])).toBe(2);
    const daily = Array.from({ length: 10 }, (_, i) => at(i * 20 * HOUR, 'critical'));
    expect(countWouldBeIncidents(daily)).toBe(2);
  });

  it('lower severities need more in one hour', () => {
    const high = (n: number, step: number) => Array.from({ length: n }, (_, i) => at(i * step, 'high'));
    expect(countWouldBeIncidents(high(2, MINUTE))).toBe(0);
    expect(countWouldBeIncidents(high(3, MINUTE))).toBe(1);
    expect(countWouldBeIncidents(high(3, 40 * MINUTE))).toBe(0);
    const medium = Array.from({ length: 5 }, (_, i) => at(i * MINUTE, 'medium'));
    expect(countWouldBeIncidents(medium.slice(0, 4))).toBe(0);
    expect(countWouldBeIncidents(medium)).toBe(1);
    expect(countWouldBeIncidents(Array.from({ length: 50 }, (_, i) => at(i, 'low')))).toBe(0);
  });

  it('attackers and projects are apart', () => {
    expect(countWouldBeIncidents([at(0, 'critical', 'ip:203.0.113.1'), at(1, 'critical', 'ip:203.0.113.2')])).toBe(2);
    expect(countWouldBeIncidents([at(0, 'critical', 'k', 'p1'), at(1, 'critical', 'k', 'p2')])).toBe(2);
  });

  it('many users or hosts in an hour make one campaign, one user each stays for a detector', () => {
    const users = (immediate: boolean) =>
      Array.from({ length: 50 }, (_, i) => ({
        time: new Date(Date.UTC(2026, 11, 22, 10, 0, i)), severity: 'high' as const, projectId: 'p', groupingKey: `rule:r:user:u${i}`, immediate,
      }));
    expect(countWouldBeIncidents(users(false))).toBe(1);
    expect(countWouldBeIncidents(users(true))).toBe(50);
  });

  it('many addresses in an hour make one campaign', () => {
    const wave = Array.from({ length: 30 }, (_, i) => at(i * MINUTE, 'high', `ip:203.0.113.${i}`));
    expect(countWouldBeIncidents(wave)).toBe(1);
    expect(countWouldBeIncidents(wave.map((r) => ({ ...r, groupingKey: `rule:x:user:${r.groupingKey}` })))).toBe(1);
  });
});
