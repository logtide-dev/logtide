import type { Severity } from '@logtide/shared';
import { isPublicAddressKey } from '../siem/grouping/key.js';
import {
  CAMPAIGN_ENTITIES,
  HOUR_MS,
  JOIN_WITHIN_MS,
  MAX_AGE_MS,
  OPENING_SEVERITIES,
  opensIncident,
} from '../siem/grouping/thresholds.js';

export interface TestDetectionRow {
  time: Date;
  severity: Severity;
  projectId: string | null;
  groupingKey: string;
  /** Of a detector: it opens at once, whatever its severity. */
  immediate?: boolean;
}

/**
 * Incidents one rule would have opened by itself, by the rules of the grouping
 * (siem/grouping/group.ts): the same attacker within a day joins, one hour
 * decides, many addresses, users or hosts make one campaign. `rows` are in order of time.
 */
export function countWouldBeIncidents(rows: TestDetectionRow[]): number {
  const open = new Map<string, { opened: number; last: number }>();
  const waiting = new Map<string, TestDetectionRow[]>();
  const addresses = new Map<string, TestDetectionRow[]>();
  let incidents = 0;

  const joins = (key: string, at: number): boolean => {
    const incident = open.get(key);
    if (!incident || at - incident.last > JOIN_WITHIN_MS || at - incident.opened > MAX_AGE_MS) return false;
    incident.last = at;
    return true;
  };
  const start = (key: string, at: number) => {
    open.set(key, { opened: at, last: at });
    incidents++;
  };
  const lastHour = (list: TestDetectionRow[] | undefined, row: TestDetectionRow) => [
    ...(list ?? []).filter((r) => row.time.getTime() - r.time.getTime() <= HOUR_MS),
    row,
  ];

  for (const row of rows) {
    if (!row.immediate && !(OPENING_SEVERITIES as readonly string[]).includes(row.severity)) continue;
    const at = row.time.getTime();
    const key = `${row.projectId}:${row.groupingKey}`;
    if (joins(key, at)) continue;

    // One user is one incident for a detector: only its addresses make a campaign.
    if (isPublicAddressKey(row.groupingKey) || !row.immediate) {
      const campaign = `${row.projectId}:campaign`;
      if (joins(campaign, at)) continue;
      // The newest detection of each key is enough to count them.
      const seen = lastHour(addresses.get(campaign)?.filter((r) => r.groupingKey !== row.groupingKey), row);
      addresses.set(campaign, seen);
      if (seen.length >= CAMPAIGN_ENTITIES) {
        start(campaign, at);
        addresses.delete(campaign);
        continue;
      }
    }

    const pending = lastHour(waiting.get(key), row);
    if (opensIncident(pending.map((r) => ({ time: r.time, severity: r.severity, ruleId: '', placed: false, immediate: r.immediate })))) {
      start(key, at);
      waiting.delete(key);
    } else {
      waiting.set(key, pending);
    }
  }
  return incidents;
}
