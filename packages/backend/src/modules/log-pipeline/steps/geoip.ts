import type { GeoIpHitOptions, GeoIpStep, LogForPipeline } from '../types.js';
import { buildGeoHit, buildGeoLabel, buildGeoPlace, normalizeHitHost } from '../geo-place.js';
import { isMaskingLabel } from '../../pii-masking/masked-text.js';

export type GeoLookup = (ip: string) => object | null;

let geoLookup: GeoLookup | null = null;

/**
 * The lookup, null when it is not available. Imported on first use to avoid
 * crashing when GeoLite2 DB is not present, then kept: an import per log is
 * far slower than the lookup itself.
 */
export async function loadGeoLookup(): Promise<GeoLookup | null> {
  if (geoLookup) return geoLookup;
  try {
    const { geoLite2Service } = await import('../../siem/geolite2-service.js');
    geoLookup = (ip) => geoLite2Service.lookup(ip);
    return geoLookup;
  } catch {
    return null;
  }
}

export function hitHostField(hit: GeoIpHitOptions): string {
  return hit.hostField || 'http_host';
}

/**
 * Value of `<target>_hit`, or null without a host. Exported because it is
 * built again from the masked host and role once PII masking has run.
 */
export function buildHitField(
  hit: GeoIpHitOptions,
  label: string,
  meta: Record<string, unknown>
): string | null {
  const value = meta[hitHostField(hit)];
  const host = isMaskingLabel(value) ? value : normalizeHitHost(value);
  if (!host) return null;
  return buildGeoHit(label, host, hit.roleField ? meta[hit.roleField] : undefined);
}

export async function runGeoIpStep(
  step: GeoIpStep,
  log: LogForPipeline
): Promise<Record<string, unknown>> {
  return extractGeoFields(step, log.metadata ?? {}, await loadGeoLookup());
}

export function extractGeoFields(
  step: GeoIpStep,
  meta: Record<string, unknown>,
  lookup: GeoLookup | null
): Record<string, unknown> {
  const ip = meta[step.field];
  if (typeof ip !== 'string' || !ip) return {};

  try {
    const geo = lookup?.(ip) as Record<string, unknown> | null | undefined;
    if (!geo) return {};

    // Nested object (backward compatible) plus flat keys the dashboard geo map
    // panel can aggregate with reservoir.topValues, which resolves a single
    // JSON key on Timescale/ClickHouse and cannot address nested paths.
    const out: Record<string, unknown> = { [step.target]: geo };

    if (typeof geo.country === 'string' && geo.country) {
      out[`${step.target}_country`] = geo.country;
    }
    if (typeof geo.countryCode === 'string' && geo.countryCode) {
      out[`${step.target}_country_code`] = geo.countryCode;
    }
    if (typeof geo.city === 'string' && geo.city) {
      out[`${step.target}_city`] = geo.city;
    }
    if (
      typeof geo.latitude === 'number' &&
      typeof geo.longitude === 'number' &&
      typeof geo.country === 'string'
    ) {
      const place = buildGeoPlace({
        latitude: geo.latitude,
        longitude: geo.longitude,
        city: typeof geo.city === 'string' ? geo.city : null,
        country: geo.country,
      });
      if (place) out[`${step.target}_place`] = place;
    }

    if (typeof geo.country === 'string' && geo.country) {
      const label = buildGeoLabel(
        { city: typeof geo.city === 'string' ? geo.city : null, country: geo.country },
        { shortCountryNames: step.shortCountryNames === true }
      );
      if (label) {
        out[`${step.target}_label`] = label;
        if (step.hit) {
          const hit = buildHitField(step.hit, label, meta);
          if (hit) out[`${step.target}_hit`] = hit;
        }
      }
    }

    return out;
  } catch {
    return {};
  }
}
