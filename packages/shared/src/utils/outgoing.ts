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

/** Letters, digits, "_" and "-": "db" is no part of "mongodb", nor "api" of "api-gateway". */
const WORD = '[\\p{L}\\p{N}_-]';

function patternFor(name: string): string {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Addresses, as addresses: 10.0.0.1 is not in 10.0.0.12, and is in 10.0.0.1:443.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return `(?<![\\p{L}\\p{N}]|\\d\\.)${literal}(?![\\p{L}\\p{N}]|\\.\\d)`;
  if (/^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(name)) return `(?<![\\p{L}\\p{N}:])${literal}(?![\\p{L}\\p{N}]|:[0-9a-f:])`;
  // A host with its domain, or a user with theirs, goes as a whole: no piece of it stays.
  return `(?<!${WORD}|${WORD}[.@])${literal}(?:(?:[.@]|%40)${WORD}+)*(?!${WORD})`;
}

/** The name as it stands in the query of a link. */
const inLink = (name: string) =>
  encodeURIComponent(name)
    .replace(/%20/g, '+')
    .replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Entity names are at most this long. */
const MAX_NAME = 256;
/** A text at least this long may have been cut without a mark. */
const MAY_BE_CUT = 250;
const MAX_BEGINNINGS = 2_000;
const NAME_STARTS = new RegExp(`(?<!${WORD}|${WORD}[.@])\\S`, 'gu');

/** Where a text may have been cut, the last first: before a "..." and at the end of a long one. */
function cutsOf(text: string): number[] {
  const cuts = [...text.matchAll(/\.{3,}|…/g)].map((mark) => mark.index);
  if (text.length >= MAY_BE_CUT && !/(?:\.{3}|…)$/.test(text)) cuts.push(text.length);
  return cuts.reverse();
}

/** Places before a cut where a name can begin, the farthest first. */
function startsBefore(text: string, cut: number): number[] {
  const from = Math.max(0, cut - MAX_NAME);
  // One character more, to see whether the first is inside a word.
  const before = Math.max(0, from - 2);
  return [...text.slice(before, cut).matchAll(NAME_STARTS)].map((m) => before + m.index).filter((at) => at >= from);
}

/**
 * What stands right before each cut of the text, in lower case: the beginning
 * of a name, when the cut went through one. For who looks the names up.
 */
export function cutBeginnings(text: string): string[] {
  const found = new Set<string>();
  for (const cut of cutsOf(text)) {
    for (const at of startsBefore(text, cut)) {
      if (found.size >= MAX_BEGINNINGS) return [...found];
      found.add(text.slice(at, cut).toLowerCase());
    }
  }
  return [...found];
}

/** The text without the beginnings of these names that a cut left. */
function withoutBeginnings(text: string, names: readonly string[]): string {
  const lower = names.map((name) => name.toLowerCase());
  let out = text;
  // From the end, so that the places before stay where they are.
  for (const cut of cutsOf(text)) {
    const at = startsBefore(text, cut).find((start) => {
      const left = text.slice(start, cut).toLowerCase();
      return lower.some((name) => name.length > left.length && name.startsWith(left));
    });
    if (at !== undefined) out = out.slice(0, at) + WITHHELD_NAME + out.slice(cut);
  }
  return out;
}

/**
 * The text without these names, wherever they stand whole, in any case, links
 * included, and without the piece of one that a cut left.
 */
export function withoutNames(whole: string, names: readonly string[]): string {
  if (names.length === 0) return whole;
  const text = withoutBeginnings(whole, names);
  const lower = text.toLowerCase();
  return [...new Set(names.flatMap((name) => [name, inLink(name)]))]
    .filter((name) => name.length > 1 && lower.includes(name.toLowerCase()))
    // The longest first: one name can be a part of another.
    .sort((a, b) => b.length - a.length)
    .reduce((out, name) => out.replace(new RegExp(patternFor(name), 'giu'), WITHHELD_NAME), text);
}
