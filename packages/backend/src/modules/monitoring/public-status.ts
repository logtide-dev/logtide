// Pure helpers behind the public status page: what a component shows and what
// the overall banner says. No database access, unit tested on their own.

export type PublicComponentStatus = 'up' | 'down' | 'unknown';

export type PublicOverallStatus =
  | 'operational'
  | 'degraded'
  | 'outage'
  | 'incident'
  | 'maintenance'
  | 'unknown';

/** Error code of an SSL monitor whose certificate is only inside its warning window. */
export const CERT_EXPIRING_ERROR_CODE = 'cert_expiring';

/** Error code of a domain monitor whose registration has expired. */
export const DOMAIN_EXPIRED_ERROR_CODE = 'domain_expired';

/**
 * Status a visitor sees for one component.
 *
 * - A component counts as down only once its monitor reached the failure
 *   threshold (the point where the internal incident opens and people are told),
 *   so one isolated failed check does not turn the page red.
 * - A certificate that is merely close to expiry is a warning, not an outage.
 * - An expired domain is down at once: it is a confirmed date, not a failed
 *   check that could be a blip.
 */
export function publicComponentStatus(input: {
  status: string | null;
  consecutiveFailures: number | null;
  failureThreshold: number;
  lastErrorCode: string | null;
}): PublicComponentStatus {
  if (input.status === 'down') {
    if (input.lastErrorCode === CERT_EXPIRING_ERROR_CODE) return 'up';
    if (input.lastErrorCode === DOMAIN_EXPIRED_ERROR_CODE) return 'down';
    if ((input.consecutiveFailures ?? 0) < input.failureThreshold) return 'up';
    return 'down';
  }
  if (input.status === 'up') return 'up';
  return 'unknown';
}

/**
 * Banner status. Never claims "operational" while a public incident is open or a
 * maintenance is running, and never when there is nothing to show.
 */
export function computeOverallStatus(input: {
  componentStatuses: PublicComponentStatus[];
  openIncidents: number;
  activeMaintenances: number;
}): PublicOverallStatus {
  const total = input.componentStatuses.length;
  const down = input.componentStatuses.filter((s) => s === 'down').length;

  if (total > 0 && down === total) return 'outage';
  if (down > 0) return 'degraded';
  if (input.openIncidents > 0) return 'incident';
  if (input.activeMaintenances > 0) return 'maintenance';
  if (total === 0 || input.componentStatuses.every((s) => s === 'unknown')) return 'unknown';
  return 'operational';
}
