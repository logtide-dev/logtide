import { describe, it, expect } from 'vitest';
import {
  advanceExpiry,
  daysRemaining,
  parseManualDate,
  phaseFor,
  type ExpiryState,
} from '../../../../modules/monitoring/domain-expiry/phase.js';

const DAY = 86_400_000;
const NOW = new Date('2026-06-01T12:00:00Z');
const at = (days: number) => new Date(NOW.getTime() + days * DAY);
const cfg = { warningDays: 30, criticalDays: 7 };

describe('phaseFor', () => {
  it.each([
    [31, 'ok'],
    [30.5, 'ok'],
    [30, 'warning'],
    [7.5, 'warning'],
    [7, 'critical'],
    [0.01, 'critical'],
    [0, 'expired'],
    [-3, 'expired'],
  ])('%s days left is %s', (days, phase) => {
    expect(phaseFor(at(days), NOW, cfg)).toBe(phase);
  });

  it('counts whole days, negative once expired', () => {
    expect(daysRemaining(at(6.9), NOW)).toBe(6);
    expect(daysRemaining(at(-0.5), NOW)).toBe(-1);
  });
});

describe('parseManualDate', () => {
  it('means the end of that day in UTC, so the expiry day itself is not expired', () => {
    expect(parseManualDate('2027-03-04')?.toISOString()).toBe('2027-03-04T23:59:59.000Z');
  });

  it.each(['', '2027-02-30', '04/03/2027', '2027-3-4', 'tomorrow'])('refuses %j', (v) => {
    expect(parseManualDate(v)).toBeNull();
  });
});

describe('advanceExpiry', () => {
  const run = (prev: ExpiryState | null, expiresAt: Date, now = NOW, c = cfg) =>
    advanceExpiry(prev, expiresAt, now, c);

  it('says nothing while the date is far', () => {
    expect(run(null, at(200)).change).toBeNull();
  });

  it('announces each phase exactly once on the way down', () => {
    const expiresAt = at(40);
    let state: ExpiryState | null = null;
    const seen: string[] = [];
    for (let d = 0; d <= 45; d += 0.5) {
      const step = run(state, expiresAt, at(d));
      state = step.state;
      if (step.change) seen.push(`${step.change.kind}:${step.change.phase}`);
    }
    expect(seen).toEqual(['expiring:warning', 'expiring:critical', 'expired:expired']);
  });

  it('announces only the phase actually reached on a first late check', () => {
    expect(run(null, at(-2)).change).toMatchObject({ kind: 'expired', phase: 'expired', previousPhase: 'ok' });
    expect(run(null, at(3)).change).toMatchObject({ kind: 'expiring', phase: 'critical' });
  });

  it('announces a renewal when the date moves later', () => {
    const critical = run(null, at(3)).state;
    const renewed = run(critical, at(368));
    expect(renewed.change).toMatchObject({ kind: 'renewed', phase: 'ok', previousPhase: 'critical' });
    expect(run(renewed.state, at(368)).change).toBeNull();
  });

  it('announces a renewal that still lands inside the warning window', () => {
    const critical = run(null, at(3)).state;
    expect(run(critical, at(20)).change).toMatchObject({ kind: 'renewed', phase: 'warning' });
  });

  it('ignores a date that wobbles by hours around a threshold', () => {
    const warning = run(null, at(30)).state;
    const wobble = run(warning, at(30.2));
    expect(wobble.change).toBeNull();
    expect(wobble.state).toEqual(warning);
    expect(run(wobble.state, at(30)).change).toBeNull();
  });

  it('lowers the phase silently when only the thresholds change', () => {
    const critical = run(null, at(5)).state;
    const lowered = run(critical, at(5), NOW, { warningDays: 30, criticalDays: 3 });
    expect(lowered.change).toMatchObject({ kind: 'silent', phase: 'warning', previousPhase: 'critical' });
  });
});
