import type { Severity } from '@logtide/shared';

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** Detections in one hour that open an incident. */
export const HIGH_COUNT = 3;
export const HIGH_RULES = 2;
export const MEDIUM_COUNT = 5;
/** Different addresses, users or hosts for one rule in one hour that make a campaign. */
export const CAMPAIGN_ENTITIES = 5;
/** A detection joins within this time from the last one... */
export const JOIN_WITHIN_MS = DAY_MS;
/** ...and while the incident is younger than this. */
export const MAX_AGE_MS = 7 * DAY_MS;
export const MUTE_MS = DAY_MS;
export const ENTITIES_PER_TRACE = 10;
/** Keys an incident has when traces stop adding others: each trace could bring its ten. */
export const ENTITIES_PER_INCIDENT = 20;

/** Severities that can open an incident. */
export const OPENING_SEVERITIES = ['critical', 'high', 'medium'] as const satisfies readonly Severity[];

export interface CountedDetection {
  time: Date;
  severity: Severity;
  ruleId: string;
  /** Already in another active incident (a campaign). */
  placed: boolean;
  /** Of a detector, which has its own brakes: it opens without reaching the thresholds. */
  immediate?: boolean;
  /** Counts with others but opens nothing without one of another kind (file integrity). */
  passive?: boolean;
}

/**
 * True when the detections of one key open an incident. Higher severities count
 * towards the lower thresholds. A detection that already sits in an incident
 * only counts as "another rule": it was told about there.
 */
export function opensIncident(detections: CountedDetection[]): boolean {
  const sorted = [...detections].sort((a, b) => a.time.getTime() - b.time.getTime());
  if (sorted.some((d) => (d.severity === 'critical' || d.immediate) && !d.placed)) return true;

  let from = 0;
  for (let to = 0; to < sorted.length; to++) {
    while (sorted[to].time.getTime() - sorted[from].time.getTime() > HOUR_MS) from++;
    const window = sorted.slice(from, to + 1).filter((d) => d.severity !== 'low' && d.severity !== 'informational');
    const free = window.filter((d) => !d.placed);
    if (free.every((d) => d.passive)) continue;
    if (free.length >= MEDIUM_COUNT) return true;
    const freeHigh = free.filter((d) => d.severity !== 'medium');
    if (freeHigh.length >= HIGH_COUNT) return true;
    const highRules = new Set(window.filter((d) => d.severity !== 'medium').map((d) => d.ruleId));
    if (freeHigh.length > 0 && highRules.size >= HIGH_RULES) return true;
  }
  return false;
}

const RANK: Record<Severity, number> = { informational: 0, low: 1, medium: 2, high: 3, critical: 4 };

export function isMoreSevere(a: Severity, b: Severity): boolean {
  return RANK[a] > RANK[b];
}

export function highestSeverity(severities: Severity[]): Severity {
  return severities.reduce((max, s) => (isMoreSevere(s, max) ? s : max), 'informational' as Severity);
}
