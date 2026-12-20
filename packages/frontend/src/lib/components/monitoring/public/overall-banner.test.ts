import { describe, it, expect } from 'vitest';
import { overallBanner } from './overall-banner';

describe('overallBanner', () => {
  it('says operational only for operational', () => {
    expect(overallBanner('operational').label).toBe('All systems operational');
    for (const s of ['incident', 'maintenance', 'unknown', 'degraded', 'outage', 'something-new']) {
      expect(overallBanner(s).label).not.toMatch(/operational/i);
    }
  });

  it('labels incident and maintenance', () => {
    expect(overallBanner('incident').label).toBe('Ongoing incident');
    expect(overallBanner('maintenance').label).toBe('Maintenance in progress');
  });

  it('has a neutral text with nothing to show', () => {
    expect(overallBanner('unknown').label).toBe('No status information yet');
  });
});
