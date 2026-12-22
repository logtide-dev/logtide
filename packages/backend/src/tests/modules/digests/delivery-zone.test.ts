import { describe, it, expect } from 'vitest';
import { isConfigDue } from '../../../queue/jobs/digest-dispatch.js';

const config = (over: Partial<Parameters<typeof isConfigDue>[0]> = {}) => ({
  frequency: 'daily' as const,
  delivery_hour: 8,
  delivery_day_of_week: null,
  last_sent_at: null,
  ...over,
});
const due = (over: Parameters<typeof config>[0], at: string) => isConfigDue(config(over), new Date(at));

describe('digest delivery in its time zone', () => {
  it('stays on UTC without a zone', () => {
    expect(due({}, '2026-06-10T08:00:05Z')).toBe(true);
    expect(due({}, '2026-06-10T06:00:05Z')).toBe(false);
  });
  it('follows the local hour, at the first full hour where the zone has minutes', () => {
    expect(due({ time_zone: 'Europe/Rome' }, '2026-06-10T06:00:05Z')).toBe(true);
    expect(due({ time_zone: 'Europe/Rome' }, '2026-06-10T08:00:05Z')).toBe(false);
    expect(due({ time_zone: 'Asia/Kolkata' }, '2026-06-10T03:00:05Z')).toBe(true);
  });
  it('never sends a weekly digest that has no weekday', () => {
    expect(due({ frequency: 'weekly' }, '2026-06-10T08:00:05Z')).toBe(false);
  });
});
