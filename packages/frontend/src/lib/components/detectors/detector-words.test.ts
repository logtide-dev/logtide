import { describe, it, expect } from 'vitest';
import { actsNow, productionActions, servicesInWords, settingsInWords } from './detector-text';
import { testResult } from './test-text';

const travel = (over = {}, config = {}) => ({
  type: 'impossible_travel' as const, severity: 'high' as const, opensIncident: true, channelIds: [] as string[],
  config: { signIns: [{ name: 'VPN', query: 'q', userFields: ['u'], ipFields: ['i'] }], maxSpeedKmh: 900, minDistanceKm: 500, excludedUsers: [], vpnRanges: [], officeRanges: [], ...config },
  ...over,
});

describe('a detector in words', () => {
  it('says what it does now and what it will do', () => {
    expect(actsNow(travel({ channelIds: ['a', 'b'] }))).toBe('Opens security incidents and tells 2 chosen channels.');
    expect(productionActions(travel())).toBe('It will open security incidents. They are announced like any new incident.');
    expect(productionActions(travel({ opensIncident: false }))).toBe('It will only record detections: no incident and no channel is chosen.');
    expect(actsNow(travel({ opensIncident: false }))).toBe('Only records detections: no incident and no channel is chosen.');
  });

  it('puts the settings in a line each', () => {
    expect(settingsInWords(travel(), 'all projects')).toEqual({
      watches: 'VPN sign-ins in all projects.',
      limits: 'Journeys faster than 900 km per hour and longer than 500 km.',
      then: 'Severity High, opens an incident.',
    });
    const more = settingsInWords(travel({ channelIds: ['a'] }, { excludedUsers: ['root'], vpnRanges: ['a', 'b'], signIns: [{ query: 'q' }] }), 'Shop');
    expect(more.watches).toBe('sign-ins from 1 search in Shop.');
    expect(more.limits).toContain('1 account never judged. 2 VPN or office ranges known.');
    expect(more.then).toBe('Severity High, opens an incident and tells 1 channel.');
    const services = ['api', 'web', 'cron', 'db'].map((service) => ({ projectId: 'p', service }));
    expect(settingsInWords({ ...travel(), type: 'log_volume', config: { services, timezone: 'UTC', sensitivity: 'low' } }, '')).toEqual({
      watches: '4 services: api, web and 2 more.',
      limits: 'Sensitivity low, compared with the same hour of the week (UTC).',
      then: 'Severity High, tells the alert channels of the organization.',
    });
  });

  it('counts the services and what a test found', () => {
    expect(servicesInWords([{ status: 'watching' }, { status: 'learning' }, { status: 'starting' }] as never)).toBe('1 as usual, 2 learning');
    const now = Date.parse('2026-12-23T00:00:00Z');
    const summary = { countedFrom: '2026-11-23T00:00:00Z', detections: 1, incidents: 1, incidentsAtLeast: false, services: [] } as never;
    expect(testResult(summary, true, now)).toBe('Found 1 in 30 days, it would have opened 1 incident.');
    expect(testResult(summary, false, now)).toBe('Found 1 in 30 days.');
    expect(testResult({ ...(summary as object), detections: 0 } as never, true, now)).toMatch(/^Found nothing in 30 days/);
  });
});
