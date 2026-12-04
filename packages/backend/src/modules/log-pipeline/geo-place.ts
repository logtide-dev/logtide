// ============================================================================
// geo_place metadata value format
// ============================================================================
//
// The geoip pipeline step writes a `<target>_place` flat metadata key whose
// value packs rounded coordinates and a human label into one string:
//
//   "41.90,12.50|Rome, Italy"
//
// One string means the geo map panel's points mode is a single topValues
// group-by (no raw-row scanning). Coordinates are rounded to 2 decimals
// (~1 km) BEFORE formatting, so equal locations always produce the same
// string and cardinality stays bounded.
//
// parseGeoPlace treats input as untrusted: any client can write arbitrary
// strings under this metadata key, so everything is validated and invalid
// values yield null (callers drop and count them).

const MAX_LABEL_LENGTH = 80;

export interface GeoPlaceInput {
  latitude: number;
  longitude: number;
  city: string | null;
  country: string;
}

export function buildGeoPlace(geo: GeoPlaceInput): string | null {
  if (!Number.isFinite(geo.latitude) || !Number.isFinite(geo.longitude)) return null;

  const lat = geo.latitude.toFixed(2);
  const lon = geo.longitude.toFixed(2);
  const city = geo.city ? geo.city.replaceAll('|', '') : null;
  const country = geo.country.replaceAll('|', '');
  const label = city ? `${city}, ${country}` : country;
  return `${lat},${lon}|${label}`;
}

export function parseGeoPlace(
  value: string
): { lat: number; lon: number; label: string } | null {
  const sep = value.indexOf('|');
  if (sep <= 0) return null;

  const coords = value.slice(0, sep).split(',');
  if (coords.length !== 2) return null;

  const lat = Number(coords[0]);
  const lon = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;

  const label = value.slice(sep + 1, sep + 1 + MAX_LABEL_LENGTH);
  return { lat, lon, label };
}

// ============================================================================
// geo_label and geo_hit (issue #308)
// ============================================================================
//
// geo_label is the human part of geo_place without coordinates, for Top-N and
// log tables. geo_hit joins it with the host the client reached (and an
// optional role read from metadata) so one Top-N dimension can rank
// "where from -> what they hit". Both are bounded: the host is reduced to a
// bare hostname (no scheme, port or path) and every part is capped.

const SHORT_COUNTRY_NAMES: Record<string, string> = {
  'United States': 'USA',
  'United Kingdom': 'UK',
  'United Arab Emirates': 'UAE',
  'Bosnia and Herzegovina': 'Bosnia',
  'Dominican Republic': 'Dominican Rep.',
  'Central African Republic': 'CAR',
  'Democratic Republic of the Congo': 'DR Congo',
  'Republic of the Congo': 'Congo',
  'Saint Vincent and the Grenadines': 'St Vincent',
  'Saint Kitts and Nevis': 'St Kitts',
  'Antigua and Barbuda': 'Antigua',
  'Papua New Guinea': 'PNG',
  'Federated States of Micronesia': 'Micronesia',
  'British Virgin Islands': 'BVI',
  'U.S. Virgin Islands': 'USVI',
};

const MAX_HOST_LENGTH = 100;
const MAX_ROLE_LENGTH = 40;

export function shortCountryName(country: string): string {
  return SHORT_COUNTRY_NAMES[country] ?? country;
}

export function buildGeoLabel(
  geo: { city: string | null; country: string },
  options: { shortCountryNames?: boolean } = {}
): string | null {
  const rawCountry = geo.country.trim();
  if (!rawCountry) return null;
  const country = options.shortCountryNames ? shortCountryName(rawCountry) : rawCountry;
  const city = geo.city?.trim();
  const label = city ? `${city}, ${country}` : country;
  return label.slice(0, MAX_LABEL_LENGTH);
}

/** Reduces a host header or URL to a lowercase hostname, or null. */
export function normalizeHitHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let host = value.trim().toLowerCase();
  if (!host) return null;
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  host = host.split(/[/?#]/, 1)[0];
  host = host.replace(/^[^@]*@/, '');
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    host = end > 0 ? host.slice(0, end + 1) : host;
  } else {
    host = host.replace(/:\d+$/, '');
  }
  if (!host) return null;
  return host.slice(0, MAX_HOST_LENGTH);
}

export function buildGeoHit(label: string, host: string, role?: unknown): string {
  const cleanRole = typeof role === 'string' ? role.trim().slice(0, MAX_ROLE_LENGTH) : '';
  const target = cleanRole ? `${host} - ${cleanRole}` : host;
  return `${label} → ${target}`;
}
