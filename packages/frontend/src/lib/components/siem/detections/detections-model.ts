import { DETECTION_SOURCE_FILTERS, timeRangePresetToMs } from '@logtide/shared';
import type { DetectionEntityRef, DetectionEntityType, DetectionEvent, DetectionGroup, DetectionGroupRef, DetectionSourceFilter, DetectionSourceKind, PackCategory, Severity } from '@logtide/shared';
import type { TimeRangeValue } from '$lib/stores/scope';

export const PAGE_SIZE = 50;
/** The server takes this many rows of the grouped list in one action. */
export const MAX_SELECTED_ROWS = 50;

export const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low', 'informational'];
export const CATEGORIES: PackCategory[] = ['security', 'reliability', 'database', 'business'];
export const ENTITY_TYPES: DetectionEntityType[] = ['ip', 'user', 'host', 'service'];
export const ENTITY_LABEL: Record<DetectionEntityType, string> = {
  ip: 'IP',
  user: 'User',
  host: 'Host',
  service: 'Service',
};

export const SOURCE_FILTER_LABEL: Record<DetectionSourceFilter, string> = {
  sigma: 'Sigma rules',
  detector: 'Detectors',
  wazuh: 'Wazuh',
  external: 'Other receivers',
};

export interface DetectionFilterState {
  ruleId?: string;
  source: DetectionSourceFilter[];
  /** Only what rules and detectors in test found, apart from every other view. */
  test: boolean;
  severity: Severity[];
  category: PackCategory[];
  service?: string;
  entity?: { type: DetectionEntityType; value: string };
  withoutIncident: boolean;
  page: number;
}

const KEYS = ['ruleId', 'source', 'test', 'severity', 'category', 'service', 'entityType', 'entity', 'incident', 'page'];

const OPEN_KEY = 'detection';

/** The detection open in the side panel: the newest one of its row. */
export const openDetection = (url: URL): string | null => url.searchParams.get(OPEN_KEY) || null;

/** The address of the list with this detection open, or with none. */
export function withDetection(base: URL, id: string | null): string {
  const next = new URL(base.href);
  if (id) next.searchParams.set(OPEN_KEY, id);
  else next.searchParams.delete(OPEN_KEY);
  return `${next.pathname}${next.search}`;
}

/** The page of one detection, and of what is alike in its row. */
export const detectionHref = (id: string): string => `/dashboard/security/detections/${encodeURIComponent(id)}`;

function list<T extends string>(url: URL, key: string, allowed: readonly T[]): T[] {
  const parts = url.searchParams.getAll(key).flatMap((v) => v.split(','));
  return allowed.filter((a) => parts.includes(a));
}

export function parseFilters(url: URL): DetectionFilterState {
  const p = url.searchParams;
  const page = Number.parseInt(p.get('page') ?? '', 10);
  const state: DetectionFilterState = {
    source: list(url, 'source', DETECTION_SOURCE_FILTERS),
    test: p.get('test') === 'true',
    severity: list(url, 'severity', SEVERITY_ORDER),
    category: list(url, 'category', CATEGORIES),
    withoutIncident: p.get('incident') === 'none',
    page: Number.isFinite(page) && page >= 1 ? page : 1,
  };
  const ruleId = p.get('ruleId');
  if (ruleId) state.ruleId = ruleId;
  const service = p.get('service');
  if (service) state.service = service;
  const type = p.get('entityType') as DetectionEntityType | null;
  const value = p.get('entity');
  if (type && ENTITY_TYPES.includes(type) && value) state.entity = { type, value };
  return state;
}

/** Other filters close the open detection: it may not be in the new list. */
export function serializeFilters(state: DetectionFilterState, base: URL): URL {
  const next = new URL(base.href);
  const p = next.searchParams;
  for (const key of [...KEYS, OPEN_KEY]) p.delete(key);
  if (state.ruleId) p.set('ruleId', state.ruleId);
  if (state.source.length > 0) p.set('source', state.source.join(','));
  if (state.test) p.set('test', 'true');
  if (state.severity.length > 0) p.set('severity', state.severity.join(','));
  if (state.category.length > 0) p.set('category', state.category.join(','));
  if (state.service) p.set('service', state.service);
  if (state.entity) {
    p.set('entityType', state.entity.type);
    p.set('entity', state.entity.value);
  }
  if (state.withoutIncident) p.set('incident', 'none');
  if (state.page > 1) p.set('page', String(state.page));
  return next;
}

export function hasFilters(s: DetectionFilterState): boolean {
  return !!(s.ruleId || s.service || s.entity || s.withoutIncident || s.test || s.source.length || s.severity.length || s.category.length);
}

/** Address of the Detections page with these filters, for links from elsewhere. */
export function detectionsHref(filter: Partial<DetectionFilterState>): string {
  const url = serializeFilters(
    { source: [], test: false, severity: [], category: [], withoutIncident: false, page: 1, ...filter },
    new URL('http://x/dashboard/security/detections')
  );
  return `${url.pathname}${url.search}`;
}

/** The page of what made a detection. Rules of external tools have none of their own. */
export function sourceHref(kind: DetectionSourceKind, id: string): string | null {
  if (kind === 'sigma') return `/dashboard/security/rules/${id}`;
  return kind === 'detector' ? `/dashboard/security/detectors/${id}` : null;
}

/**
 * Where to tell an impossible travel detector about one of its alerts, with the
 * user and the two places filled in. Null for any other detection.
 */
export function travelAnswerHref(d: Pick<DetectionEvent, 'sourceKind' | 'ruleId' | 'matchedFields'>): string | null {
  const user = d.matchedFields?.travel_user;
  const pair = d.matchedFields?.pair;
  if (d.sourceKind !== 'detector' || typeof user !== 'string' || typeof pair !== 'string') return null;
  const [a, b] = pair.split('~');
  const params = new URLSearchParams({ user, a, b: b ?? '' });
  return `/dashboard/security/detectors/${d.ruleId}?${params}#decisions`;
}

export const SOURCE_LABEL: Record<Exclude<DetectionSourceKind, 'sigma'>, string> = {
  detector: 'Detector',
  external: 'External tool',
};

/** The period of the scope at `now`. A preset has no end: the list sets one from what it reads. */
export function periodOf(range: TimeRangeValue, now: Date): { from: string; to?: string } {
  if (range.kind === 'custom') return { from: range.from, to: range.to };
  return { from: new Date(now.getTime() - timeRangePresetToMs(range.preset)).toISOString() };
}

/** A row of the grouped list stays the same row while detections join it. */
export function groupKey(g: DetectionGroupRef): string {
  return JSON.stringify([
    g.ruleId ?? g.sigmaRuleId, g.projectId, g.service, g.severity, g.entity?.type ?? null, g.entity?.value ?? null, g.incidentId,
  ]);
}

/** What the server wants back to act on a row. */
export function groupRef(g: DetectionGroup): DetectionGroupRef {
  const { ruleId, projectId, service, severity, entity, incidentId, from, to } = g;
  return { ruleId, projectId, service, severity, entity, incidentId, from, to };
}

/** Just after the newest detection of a row: its time lost the microseconds. */
export function rowEnd(g: Pick<DetectionGroupRef, 'to'>): string {
  return new Date(new Date(g.to).getTime() + 1).toISOString();
}

/** A value hidden by masking reads better as such than as its whole hash. */
export function entityText(value: string): string {
  const hashed = /^\[HASH:([0-9a-f]+)\]$/.exec(value);
  return hashed ? `hidden value ${hashed[1].slice(0, 8)}` : value;
}

export const count = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

const IP = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f]*:[0-9a-f:.]*:[0-9a-f:.]*)$/i;

/** What a typed value is: an address says so itself, anything else is not one. */
export function entityTypeOf(value: string, chosen: DetectionEntityType): DetectionEntityType {
  if (IP.test(value)) return 'ip';
  return chosen === 'ip' && !value.startsWith('[HASH:') ? 'user' : chosen;
}

/** The row of a detection opened from a link, when the list does not show it. */
export function groupOf(newest: DetectionEvent, oldest: DetectionEvent, total: number): DetectionGroup {
  return {
    ruleId: newest.ruleId,
    sourceKind: newest.sourceKind,
    sigmaRuleId: newest.sigmaRuleId,
    ruleTitle: newest.ruleTitle,
    projectId: newest.projectId,
    service: newest.service,
    severity: newest.severity,
    category: newest.category,
    entity: newest.primaryEntity ?? null,
    incidentId: newest.incidentId,
    count: total,
    from: new Date(oldest.time).toISOString(),
    to: new Date(newest.time).toISOString(),
    latestDetectionId: newest.id,
  };
}

/** Addresses, users and hosts of some detections, each once, the one they are grouped by first. */
export function entitiesOf(group: DetectionGroup, detections: DetectionEvent[]): DetectionEntityRef[] {
  const seen = new Map<string, DetectionEntityRef>();
  for (const e of [group.entity, ...detections.flatMap((d) => d.entities ?? [])]) {
    if (!e || e.type === 'service') continue;
    const key = `${e.type}:${e.value}`;
    if (!seen.has(key)) seen.set(key, { type: e.type, value: e.value });
  }
  return [...seen.values()];
}

const WHO: Record<DetectionEntityType, string> = {
  ip: 'involving the address',
  user: 'involving the user',
  host: 'on the host',
  service: 'on the service',
};

const DID: Record<DetectionSourceKind, string> = {
  sigma: 'This rule matched',
  detector: 'This detector fired',
  external: 'An external tool reported this',
};

/** What happened, in the parts of one sentence: the values stand out from the words. */
export function whatHappened(g: DetectionGroup): { did: string; times: string; before: string; who: string | null } {
  const who = g.entity && g.entity.type !== 'service' ? entityText(g.entity.value) : null;
  return {
    did: DID[g.sourceKind],
    before: who ? WHO[g.entity!.type] : '',
    who,
    times: g.count === 1 ? 'once' : `${g.count.toLocaleString('en-US')} times`,
  };
}

/** The same sentence as plain text. */
export function happenedText(g: DetectionGroup): string {
  const said = whatHappened(g);
  return `${said.did} ${said.times} on ${g.service}${said.who ? `, ${said.before} ${said.who}` : ''}.`;
}

export interface TextPart {
  text: string;
  match: boolean;
}

/** The values of matched fields, longest first. One or two characters would mark half of the text. */
function matchedValues(fields: Record<string, unknown>, text: string): string[] {
  const values = Object.values(fields)
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .filter((v) => typeof v === 'string' || typeof v === 'number')
    .map((v) => String(v).trim())
    .filter((v) => v.length > 2 && v !== text.trim());
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/** A log message cut where the values the rule matched on are, to mark them. */
export function markMatches(text: string, fields: Record<string, unknown> | null): TextPart[] {
  const values = matchedValues(fields ?? {}, text);
  if (values.length === 0) return [{ text, match: false }];
  const pattern = new RegExp(`(${values.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  // With one group, split gives the matches at the odd places.
  return text
    .split(pattern)
    .map((part, i) => ({ text: part, match: i % 2 === 1 }))
    .filter((part) => part.text !== '');
}
