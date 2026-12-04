import { describe, it, expect, vi } from 'vitest';
import { runGeoIpStep } from '../../../modules/log-pipeline/steps/geoip.js';
import type { GeoIpStep } from '../../../modules/log-pipeline/types.js';

vi.mock('../../../modules/siem/geolite2-service.js', () => ({
  geoLite2Service: {
    lookup: vi.fn((ip: string) => {
      if (ip === '203.0.113.20') {
        return {
          ip,
          country: 'United States',
          countryCode: 'US',
          city: 'New York',
          latitude: 40.7128,
          longitude: -74.006,
        };
      }
      if (ip === '198.51.100.7') {
        return { ip, country: 'United Kingdom', countryCode: 'GB', city: null, latitude: 51.5, longitude: -0.12 };
      }
      return null;
    }),
  },
}));

const base: GeoIpStep = { type: 'geoip', field: 'client_ip', target: 'geo' };

describe('geoip step geo_label', () => {
  it('writes the place label without coordinates, full country names by default', async () => {
    const out = await runGeoIpStep(base, { metadata: { client_ip: '203.0.113.20' } } as never);
    expect(out.geo_label).toBe('New York, United States');
    expect(out.geo_place).toBe('40.71,-74.01|New York, United States');
  });

  it('shortens country names in geo_label only when asked', async () => {
    const out = await runGeoIpStep(
      { ...base, shortCountryNames: true },
      { metadata: { client_ip: '203.0.113.20' } } as never
    );
    expect(out.geo_label).toBe('New York, USA');
    expect(out.geo_place).toBe('40.71,-74.01|New York, United States');
  });

  it('labels a city-less location with the country alone', async () => {
    const out = await runGeoIpStep(
      { ...base, shortCountryNames: true },
      { metadata: { client_ip: '198.51.100.7' } } as never
    );
    expect(out.geo_label).toBe('UK');
  });
});

describe('geoip step geo_hit', () => {
  const hitStep: GeoIpStep = { ...base, shortCountryNames: true, hit: {} };

  it('is not written unless enabled', async () => {
    const out = await runGeoIpStep(base, {
      metadata: { client_ip: '203.0.113.20', http_host: 'host.domain.com' },
    } as never);
    expect(out).not.toHaveProperty('geo_hit');
  });

  it('is not written when the host field is missing', async () => {
    const out = await runGeoIpStep(hitStep, { metadata: { client_ip: '203.0.113.20' } } as never);
    expect(out).not.toHaveProperty('geo_hit');
    expect(out.geo_label).toBe('New York, USA');
  });

  it('joins label and host from http_host by default', async () => {
    const out = await runGeoIpStep(hitStep, {
      metadata: { client_ip: '203.0.113.20', http_host: 'Host.Domain.com:443' },
    } as never);
    expect(out.geo_hit).toBe('New York, USA → host.domain.com');
  });

  it('adds the role from the configured role field', async () => {
    const out = await runGeoIpStep(
      { ...hitStep, hit: { roleField: 'hit_class' } },
      { metadata: { client_ip: '203.0.113.20', http_host: 'host.domain.com', hit_class: 'agent' } } as never
    );
    expect(out.geo_hit).toBe('New York, USA → host.domain.com - agent');
  });

  it('reads a custom host field and strips scheme and path', async () => {
    const out = await runGeoIpStep(
      { ...hitStep, hit: { hostField: 'url' } },
      { metadata: { client_ip: '203.0.113.20', url: 'https://host.domain.com/agents/abc?x=1' } } as never
    );
    expect(out.geo_hit).toBe('New York, USA → host.domain.com');
  });

  it('skips a blank role', async () => {
    const out = await runGeoIpStep(
      { ...hitStep, hit: { roleField: 'hit_class' } },
      { metadata: { client_ip: '203.0.113.20', http_host: 'host.domain.com', hit_class: '  ' } } as never
    );
    expect(out.geo_hit).toBe('New York, USA → host.domain.com');
  });
});
