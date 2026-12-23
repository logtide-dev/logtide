import { describe, it, expect } from 'vitest';
import { actsNow, KIND_TEXT, productionActions, servicesInWords, settingsInWords, silenceCondition } from './detector-text';
import { testResult } from './test-text';

const travel = (over = {}, config = {}) => ({
  type: 'impossible_travel' as const, severity: 'high' as const, opensIncident: true, channelIds: [] as string[],
  config: { signIns: [{ name: 'VPN', query: 'q', userFields: ['u'], ipFields: ['i'] }], maxSpeedKmh: 900, minDistanceKm: 500, excludedUsers: [], vpnRanges: [], officeRanges: [], ...config },
  ...over,
});

describe('a detector in words', () => {
  it('says what it does now and what it will do', () => {
    expect(actsNow(travel({ channelIds: ['a', 'b'] }))).toBe('Opens security incidents and tells 2 chosen destinations.');
    expect(productionActions(travel())).toBe('It will open security incidents. They are announced like any new incident.');
    expect(productionActions(travel({ opensIncident: false }))).toBe('It will only record detections: no incident and no destination is chosen.');
    expect(actsNow(travel({ opensIncident: false }))).toBe('Only records detections: no incident and no destination is chosen.');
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
    expect(more.then).toBe('Severity High, opens an incident and tells 1 destination.');
    const services = ['api', 'web', 'cron', 'db'].map((service) => ({ projectId: 'p', service }));
    expect(settingsInWords({ ...travel(), type: 'log_volume', config: { services, timezone: 'UTC', sensitivity: 'low' } }, '')).toEqual({
      watches: '4 services: api, web and 2 more.',
      limits: 'Sensitivity low, compared with the same hour of the week (UTC).',
      then: 'Severity High, tells owners and admins in the app and the alert destinations of the organization.',
    });
  });

  it('says who a volume detector tells, what silence it hears and what misleads it', () => {
    const volume = { type: 'log_volume' as const, opensIncident: false, channelIds: ['a'] };
    expect(actsNow(volume)).toBe('Tells owners and admins in the app, and 1 chosen destination.');
    expect(productionActions({ ...volume, channelIds: [] })).toBe(
      'It will tell owners and admins in the app, and the alert destinations of the organization (owners and admins by email if there are none).',
    );
    expect(KIND_TEXT.log_volume.fires).toMatch(/in-app notice/);
    expect(KIND_TEXT.log_volume.cannotSee.join(' ')).toMatch(/no calendar/);
    expect(silenceCondition('medium')).toContain('9 of every 10');
    expect(silenceCondition('low')).toContain('20 logs or more');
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
