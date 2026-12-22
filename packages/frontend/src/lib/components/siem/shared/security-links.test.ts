import { describe, it, expect } from 'vitest';
import { incidentsLink, detectionLink } from './security-links';

describe('incidentsLink', () => {
  it('encodes ruleId and keeps source=sigma first', () => {
    const url = incidentsLink({ ruleId: 'a b/c' });
    expect(url.startsWith('/dashboard/incidents?source=sigma&')).toBe(true);
    expect(url).toContain('ruleId=a+b%2Fc');
  });

  it('combines service and technique params', () => {
    const url = new URL(incidentsLink({ service: 'api', technique: 'T1059.001' }), 'http://x');
    expect(url.searchParams.get('source')).toBe('sigma');
    expect(url.searchParams.get('service')).toBe('api');
    expect(url.searchParams.get('technique')).toBe('T1059.001');
    expect(url.searchParams.has('ruleId')).toBe(false);
  });

  it('returns just the source filter for an empty filter', () => {
    expect(incidentsLink({})).toBe('/dashboard/incidents?source=sigma');
  });
});

describe('detectionLink', () => {
  const base = { logId: 'log-1', projectId: 'p-1', time: '2026-10-01T10:00:00.000Z' };

  it('prefers the incident', () => {
    expect(detectionLink({ ...base, incidentId: 'inc-1' })).toBe('/dashboard/incidents/inc-1');
  });

  it('builds a five minute log window', () => {
    const url = new URL(detectionLink({ ...base, incidentId: null }) as string, 'http://x');
    expect(url.pathname).toBe('/dashboard/logs');
    expect(url.searchParams.get('logId')).toBe('log-1');
    expect(url.searchParams.get('project')).toBe('p-1');
    expect(url.searchParams.get('from')).toBe('2026-10-01T09:55:00.000Z');
    expect(url.searchParams.get('to')).toBe('2026-10-01T10:05:00.000Z');
  });

  it('omits project when null', () => {
    const url = new URL(detectionLink({ ...base, projectId: null, incidentId: null }) as string, 'http://x');
    expect(url.searchParams.has('project')).toBe(false);
  });

  it('is null without a logId', () => {
    expect(detectionLink({ ...base, logId: '', incidentId: null })).toBeNull();
  });
});
