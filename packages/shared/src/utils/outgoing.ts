/**
 * What of an incident may leave LogTide. Every way out (notices, exports,
 * reports, issue text) goes through `outgoingView`: with TLP:RED nothing is
 * said beyond the fact that an incident changed, and where to read about it.
 */
import type { Severity, IncidentStatus } from '../constants/siem-constants.js';
import type { IncidentPriority, Tlp } from '../types/incident.js';

export const RESTRICTED_TITLE = 'TLP:RED incident';
export const RESTRICTED_MESSAGE = 'An incident changed. Open it in LogTide for the details.';

/**
 * `external`: the content leaves LogTide, so the label applies.
 * `mcp`: whoever asks was already checked for access and sees everything, label included.
 */
export type OutgoingAudience = 'external' | 'mcp';

export interface OutgoingIncident {
  /** Null for a message that stands for many incidents. */
  id: string | null;
  tlp?: Tlp | null;
  title: string;
  description?: string | null;
  severity?: Severity | null;
  status?: IncidentStatus | null;
  priority?: IncidentPriority | null;
  caseReference?: string | null;
  affectedServices?: string[] | null;
}

export interface IncidentView {
  id: string | null;
  tlp: Tlp | null;
  /** True when everything but the label and the link was withheld. */
  restricted: boolean;
  title: string;
  description: string | null;
  severity: Severity | null;
  status: IncidentStatus | null;
  priority: IncidentPriority | null;
  caseReference: string | null;
  affectedServices: string[] | null;
  /** Path in the app. */
  link: string;
}

export function isRestrictedTlp(tlp: Tlp | null | undefined): boolean {
  return tlp === 'RED';
}

export function incidentPath(id: string | null): string {
  return id ? `/dashboard/incidents/${id}` : '/dashboard/incidents';
}

export function outgoingView(incident: OutgoingIncident, audience: OutgoingAudience): IncidentView {
  const base = { id: incident.id, tlp: incident.tlp ?? null, link: incidentPath(incident.id) };
  if (audience === 'external' && isRestrictedTlp(incident.tlp)) {
    return {
      ...base,
      restricted: true,
      title: RESTRICTED_TITLE,
      description: RESTRICTED_MESSAGE,
      severity: null,
      status: null,
      priority: null,
      caseReference: null,
      affectedServices: null,
    };
  }
  return {
    ...base,
    restricted: false,
    title: incident.title,
    description: incident.description ?? null,
    severity: incident.severity ?? null,
    status: incident.status ?? null,
    priority: incident.priority ?? null,
    caseReference: incident.caseReference ?? null,
    affectedServices: incident.affectedServices ?? null,
  };
}

/** What stands in a message for the name of somebody a TLP:RED incident is about. */
export const WITHHELD_NAME = '[name withheld]';

/** The text without these names, wherever they stand on their own ("web-1", not "web-10"). */
export function withoutNames(text: string, names: readonly string[]): string {
  const lower = text.toLowerCase();
  const found = names.filter((name) => name.length > 1 && lower.includes(name.toLowerCase()));
  // The longest first: one name can be a part of another.
  return found
    .sort((a, b) => b.length - a.length)
    .reduce((out, name) => {
      const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return out.replace(new RegExp(`(?<![\\p{L}\\p{N}_-])${literal}(?![\\p{L}\\p{N}_-])`, 'giu'), WITHHELD_NAME);
    }, text);
}
