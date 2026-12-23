export const MONITOR_TYPES = ['http', 'tcp', 'heartbeat', 'log_heartbeat', 'ssl', 'dns', 'domain'] as const;
export type MonitorType = (typeof MONITOR_TYPES)[number];

export const MONITOR_STATUS_VALUES = ['up', 'down', 'unknown'] as const;
export type MonitorStatusValue = (typeof MONITOR_STATUS_VALUES)[number];

export const INCIDENT_SOURCES = ['sigma', 'alert', 'monitor', 'manual', 'hardware', 'external'] as const;
export type IncidentSource = (typeof INCIDENT_SOURCES)[number];

/** Domain expiry monitors: the registry is asked rarely, never more than every 6 hours. */
export const DOMAIN_CHECK_MIN_INTERVAL_SECONDS = 6 * 3600;
export const DOMAIN_CHECK_DEFAULT_INTERVAL_SECONDS = 12 * 3600;
export const DOMAIN_DEFAULT_WARNING_DAYS = 30;
export const DOMAIN_DEFAULT_CRITICAL_DAYS = 7;
