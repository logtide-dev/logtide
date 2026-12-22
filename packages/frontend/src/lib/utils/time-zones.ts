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
