import { describe, it, expect } from 'vitest';
import { publicComponentStatus, computeOverallStatus } from '../../../modules/monitoring/public-status.js';

describe('publicComponentStatus', () => {
  const base = { consecutiveFailures: 2, failureThreshold: 2, lastErrorCode: 'timeout' };

  it('is down only once the failure threshold is reached', () => {
    expect(publicComponentStatus({ ...base, status: 'down', consecutiveFailures: 1 })).toBe('up');
    expect(publicComponentStatus({ ...base, status: 'down', consecutiveFailures: 2 })).toBe('down');
    expect(publicComponentStatus({ ...base, status: 'down', consecutiveFailures: 5 })).toBe('down');
  });

  it('shows an SSL certificate in its warning window as up, not down', () => {
    expect(publicComponentStatus({ ...base, status: 'down', lastErrorCode: 'cert_expiring' })).toBe('up');
    expect(publicComponentStatus({ ...base, status: 'down', lastErrorCode: 'cert_expired' })).toBe('down');
  });

  it('keeps up and unknown as they are', () => {
    expect(publicComponentStatus({ ...base, status: 'up' })).toBe('up');
    expect(publicComponentStatus({ ...base, status: 'unknown' })).toBe('unknown');
    expect(publicComponentStatus({ ...base, status: null })).toBe('unknown');
  });
});

describe('computeOverallStatus', () => {
  const calm = { openIncidents: 0, activeMaintenances: 0 };

  it('is operational when every component is up and nothing is open', () => {
    expect(computeOverallStatus({ ...calm, componentStatuses: ['up', 'up'] })).toBe('operational');
  });

  it('never says operational over an open public incident', () => {
    expect(computeOverallStatus({ ...calm, openIncidents: 1, componentStatuses: ['up'] })).toBe('incident');
  });

  it('never says operational over a running maintenance', () => {
    expect(computeOverallStatus({ ...calm, activeMaintenances: 1, componentStatuses: ['up'] })).toBe('maintenance');
  });

  it('an incident wins over a maintenance', () => {
    expect(
      computeOverallStatus({ openIncidents: 1, activeMaintenances: 1, componentStatuses: ['up'] }),
    ).toBe('incident');
  });

  it('has a neutral status with zero components', () => {
    expect(computeOverallStatus({ ...calm, componentStatuses: [] })).toBe('unknown');
  });

  it('has a neutral status when nothing was checked yet', () => {
    expect(computeOverallStatus({ ...calm, componentStatuses: ['unknown', 'unknown'] })).toBe('unknown');
  });

  it('still reports an open incident with zero components', () => {
    expect(computeOverallStatus({ ...calm, openIncidents: 1, componentStatuses: [] })).toBe('incident');
  });

  it('degraded for some down, outage for all down', () => {
    expect(computeOverallStatus({ ...calm, componentStatuses: ['up', 'down'] })).toBe('degraded');
    expect(computeOverallStatus({ ...calm, componentStatuses: ['down', 'down'] })).toBe('outage');
    expect(computeOverallStatus({ ...calm, componentStatuses: ['down'] })).toBe('outage');
  });
});

describe('an expired domain', () => {
  const component = (status: string, lastErrorCode: string | null) =>
    publicComponentStatus({ status, consecutiveFailures: 0, failureThreshold: 2, lastErrorCode });

  it('is down without any failure count, and turns the banner', () => {
    expect(component('down', 'domain_expired')).toBe('down');
    expect(computeOverallStatus({ componentStatuses: ['down'], openIncidents: 0, activeMaintenances: 0 })).toBe('outage');
    expect(
      computeOverallStatus({ componentStatuses: ['up', 'down'], openIncidents: 0, activeMaintenances: 0 })
    ).toBe('degraded');
  });

  it('leaves a domain that is only expiring up', () => {
    expect(component('up', null)).toBe('up');
  });
});
