/**
 * The zone names a picker offers. Intl.supportedValuesOf is missing in older
 * runtimes: UTC stays selectable either way, and so does `current`.
 */
export function timeZoneOptions(current?: string | null): string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };
  let names: string[] = [];
  try {
    names = intl.supportedValuesOf?.('timeZone') ?? [];
  } catch {
    // keep UTC
  }
  const set = new Set<string>(['UTC', ...names]);
  if (current) set.add(current);
  return [...set];
}

/** "UTC+1", "UTC-3:30": how far the zone is from UTC at `at`. */
export function zoneOffset(zone: string, at: Date = new Date()): string {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'shortOffset' })
      .formatToParts(at)
      .find((p) => p.type === 'timeZoneName')?.value;
    const offset = part?.replace('GMT', 'UTC') ?? 'UTC';
    return offset === 'UTC' ? 'UTC+0' : offset;
  } catch {
    return '';
  }
}

/** By zone name, city ("new york") or offset ("+1", "utc-3:30", "+01:00"). */
export function matchesZone(query: string, zone: string, offset: string): boolean {
  const q = query.trim().toLowerCase().replace(/_/g, ' ');
  if (!q) return true;
  const sign = /^(?:utc|gmt)?\s*([+-])0?(\d{1,2})(?::?(\d{2}))?$/.exec(q);
  if (sign) {
    const [, s, hours, minutes] = sign;
    const wanted = `utc${s}${Number(hours)}${minutes && minutes !== '00' ? `:${minutes}` : ''}`;
    return offset.toLowerCase() === wanted;
  }
  return zone.toLowerCase().replace(/_/g, ' ').includes(q);
}

/** The zone the browser runs in. */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}
