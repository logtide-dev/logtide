import {
  INCIDENT_PRIORITIES,
  INCIDENT_SORT_KEYS,
  TLP_LEVELS,
  outgoingView,
  quoteFieldValue,
  withoutNames,
} from '@logtide/shared';
import type {
  DetectionEvent,
  IncidentComment,
  IncidentDetectionSummary,
  IncidentHistoryEntry,
  IncidentListItem,
  IncidentPriority,
  IncidentSortKey,
  IncidentSourceEvent,
  Tlp,
  IncidentStatus,
  Severity,
} from '@logtide/shared';
import { readScopeFromUrl, writeScopeToUrl } from '$lib/stores/scope-url';
import type { IncidentDetail, IncidentSource, InboxFilters } from '$lib/api/incidents';

export const INCIDENT_STATUS_LABEL: Record<IncidentStatus, string> = {
  open: 'Open',
  investigating: 'Acknowledged',
  resolved: 'Resolved',
  false_positive: 'False positive',
};

export type IncidentStateKey = 'open' | 'acknowledged' | 'resolved' | 'false_positive';

export function incidentStateKey(status: IncidentStatus): IncidentStateKey {
  return status === 'investigating' ? 'acknowledged' : status;
}

export const INCIDENT_SOURCE_LABEL: Record<IncidentSource, string> = {
  sigma: 'Security',
  alert: 'Alert',
  monitor: 'Uptime',
  manual: 'Manual',
  hardware: 'Hardware',
  external: 'External',
};

export const DEFAULT_STATUS_FILTER: IncidentStatus[] = ['open', 'investigating'];

const ALL_STATUSES: IncidentStatus[] = ['open', 'investigating', 'resolved', 'false_positive'];
const ALL_SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low', 'informational'];
const ALL_SOURCES: IncidentSource[] = ['sigma', 'alert', 'monitor', 'manual', 'hardware', 'external'];

export interface IncidentActions {
  acknowledge: boolean;
  resolve: boolean;
  reopen: boolean;
  falsePositive: boolean;
  publishToStatusPage: boolean;
  exportPdf: boolean;
}

export function availableActions(
  incident: Pick<IncidentListItem, 'status' | 'source'>
): IncidentActions {
  const { status, source } = incident;
  const active = status === 'open' || status === 'investigating';
  return {
    acknowledge: status === 'open',
    resolve: active,
    reopen: status === 'resolved' || status === 'false_positive',
    falsePositive: active && source === 'sigma',
    publishToStatusPage: source === 'monitor',
    exportPdf: source === 'sigma',
  };
}

// ---------------------------------------------------------------------------
// Inbox URL state
// ---------------------------------------------------------------------------

export type InboxAssignee = 'me' | 'unassigned' | 'anyone';

export interface InboxUrlState {
  projectIds: string[];
  status: IncidentStatus[] | 'all';
  severity: Severity[];
  source: IncidentSource[];
  assignee: InboxAssignee;
  service?: string;
  technique?: string;
  ruleId?: string;
  priority?: IncidentPriority[];
  /** `none` = no label. */
  tlp?: (Tlp | 'none')[];
  /** Part of the title. */
  q?: string;
  /** Days, `YYYY-MM-DD` in the viewer's time zone. */
  from?: string;
  to?: string;
  sort?: IncidentSortKey;
  order?: 'asc' | 'desc';
  page: number;
}

function listParam<T extends string>(url: URL, key: string, allowed: readonly T[]): T[] {
  const out: T[] = [];
  for (const raw of url.searchParams.getAll(key)) {
    for (const part of raw.split(',')) {
      const v = part.trim() as T;
      if (v && allowed.includes(v) && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

/** Local midnight of a `YYYY-MM-DD` day, null when it is not one. */
export function dayStart(day: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const date = new Date(`${day}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function parseInboxUrl(url: URL, currentUserId: string | null): InboxUrlState {
  const p = url.searchParams;
  const statusRaw = p.getAll('status').flatMap((v) => v.split(',').map((s) => s.trim()));
  let status: IncidentStatus[] | 'all' = [...DEFAULT_STATUS_FILTER];
  if (statusRaw.includes('all')) {
    status = 'all';
  } else {
    const parsed = listParam(url, 'status', ALL_STATUSES);
    if (parsed.length > 0) status = parsed;
  }

  const assigneeRaw = p.get('assignee');
  let assignee: InboxAssignee = 'anyone';
  if (assigneeRaw === 'me' || (currentUserId && assigneeRaw === currentUserId)) assignee = 'me';
  else if (assigneeRaw === 'unassigned') assignee = 'unassigned';

  const pageNum = Number.parseInt(p.get('page') ?? '', 10);
  const state: InboxUrlState = {
    projectIds: readScopeFromUrl(url).projectIds ?? [],
    status,
    severity: listParam(url, 'severity', ALL_SEVERITIES),
    source: listParam(url, 'source', ALL_SOURCES),
    assignee,
    page: Number.isFinite(pageNum) && pageNum >= 1 ? pageNum : 1,
  };
  const service = p.get('service');
  const technique = p.get('technique');
  const ruleId = p.get('ruleId');
  if (service) state.service = service;
  if (technique) state.technique = technique;
  if (ruleId) state.ruleId = ruleId;
  const priority = listParam(url, 'priority', INCIDENT_PRIORITIES);
  if (priority.length > 0) state.priority = priority;
  const tlp = listParam<Tlp | 'none'>(url, 'tlp', [...TLP_LEVELS, 'none']);
  if (tlp.length > 0) state.tlp = tlp;
  const q = p.get('q')?.trim();
  if (q) state.q = q.slice(0, 200);
  const from = p.get('from');
  const to = p.get('to');
  if (from && dayStart(from)) state.from = from;
  if (to && dayStart(to)) state.to = to;
  const sort = p.get('sort') as IncidentSortKey | null;
  if (sort && INCIDENT_SORT_KEYS.includes(sort)) {
    state.sort = sort;
    state.order = p.get('order') === 'asc' ? 'asc' : 'desc';
  }
  return state;
}

export function serializeInboxUrl(state: InboxUrlState, base: URL): URL {
  const next = new URL(base.href);
  for (const key of [
    'project',
    'projectId',
    'status',
    'severity',
    'source',
    'assignee',
    'service',
    'technique',
    'ruleId',
    'priority',
    'tlp',
    'q',
    'from',
    'to',
    'sort',
    'order',
    'page',
  ]) {
    next.searchParams.delete(key);
  }
  const p = next.searchParams;
  if (state.projectIds.length > 0) p.set('project', state.projectIds.join(','));
  if (state.status === 'all') p.set('status', 'all');
  else if (!sameSet(state.status, DEFAULT_STATUS_FILTER)) p.set('status', state.status.join(','));
  if (state.severity.length > 0) p.set('severity', state.severity.join(','));
  if (state.source.length > 0) p.set('source', state.source.join(','));
  if (state.assignee !== 'anyone') p.set('assignee', state.assignee);
  if (state.service) p.set('service', state.service);
  if (state.technique) p.set('technique', state.technique);
  if (state.ruleId) p.set('ruleId', state.ruleId);
  if (state.priority?.length) p.set('priority', state.priority.join(','));
  if (state.tlp?.length) p.set('tlp', state.tlp.join(','));
  if (state.q) p.set('q', state.q);
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  if (state.sort) {
    p.set('sort', state.sort);
    p.set('order', state.order ?? 'desc');
  }
  if (state.page > 1) p.set('page', String(state.page));
  return next;
}

export function toInboxFilters(
  state: InboxUrlState,
  organizationId: string,
  pageSize: number
): InboxFilters {
  const filters: InboxFilters = {
    organizationId,
    status: state.status === 'all' ? undefined : state.status,
    limit: pageSize,
    offset: (Math.max(1, state.page) - 1) * pageSize,
  };
  if (state.projectIds.length > 0) filters.projectIds = state.projectIds;
  if (state.severity.length > 0) filters.severity = state.severity;
  if (state.source.length > 0) filters.source = state.source;
  if (state.assignee === 'me') filters.assignee = { kind: 'me' };
  else if (state.assignee === 'unassigned') filters.assignee = { kind: 'unassigned' };
  if (state.service) filters.service = state.service;
  if (state.technique) filters.technique = state.technique;
  if (state.ruleId) filters.ruleId = state.ruleId;
  if (state.priority?.length) filters.priority = state.priority;
  if (state.tlp?.length) filters.tlp = state.tlp;
  if (state.q) filters.q = state.q;
  const from = state.from ? dayStart(state.from) : null;
  const to = state.to ? dayStart(state.to) : null;
  if (from) filters.from = from.toISOString();
  if (to) {
    to.setHours(23, 59, 59, 999);
    filters.to = to.toISOString();
  }
  if (state.sort) {
    filters.sort = state.sort;
    filters.order = state.order ?? 'desc';
  }
  return filters;
}

export function incidentLastEventAt(
  i: Partial<Pick<IncidentListItem, 'lastEventAt' | 'timeWindowEnd' | 'updatedAt'>>
): string | Date {
  return (i.lastEventAt ?? i.timeWindowEnd ?? i.updatedAt) as string | Date;
}

// ---------------------------------------------------------------------------
// Merged timeline
// ---------------------------------------------------------------------------

export type TimelineEntry =
  | { kind: 'detection'; id: string; time: string | Date; detection: DetectionEvent }
  | {
      kind: IncidentSourceEvent['kind'];
      id: string;
      time: string | Date;
      event: IncidentSourceEvent;
    }
  | { kind: 'comment'; id: string; time: string | Date; comment: IncidentComment }
  | { kind: 'history'; id: string; time: string | Date; entry: IncidentHistoryEntry };

const ts = (v: string | Date): number => new Date(v).getTime() || 0;

export function buildMergedTimeline(
  detail: Pick<IncidentDetail, 'detections' | 'comments' | 'history'> &
    Partial<Pick<IncidentDetail, 'sourceEvents' | 'incident'>>
): TimelineEntry[] {
  const sourceEvents = detail.sourceEvents ?? [];
  const entries: TimelineEntry[] = [];
  for (const d of detail.detections ?? []) {
    entries.push({ kind: 'detection', id: `d-${d.id}`, time: d.time, detection: d });
  }
  for (const e of sourceEvents) {
    entries.push({ kind: e.kind, id: `s-${e.id}`, time: e.time, event: e });
  }
  for (const c of detail.comments ?? []) {
    entries.push({ kind: 'comment', id: `c-${c.id}`, time: c.createdAt, comment: c });
  }
  const derived = sourceEvents.length > 0;
  for (const h of detail.history ?? []) {
    // source_event (and the created row of alert/monitor incidents) are already
    // represented by sourceEvents.
    if (h.action === 'source_event') continue;
    if (h.action === 'created' && derived) continue;
    entries.push({ kind: 'history', id: `h-${h.id}`, time: h.createdAt, entry: h });
  }
  return entries.sort((a, b) => ts(b.time) - ts(a.time));
}

// ---------------------------------------------------------------------------
// Link builders
// ---------------------------------------------------------------------------

const THIRTY_MIN = 30 * 60 * 1000;

export function buildIncidentLogsUrl(
  incident: Pick<
    IncidentListItem,
    'projectId' | 'traceId' | 'affectedServices' | 'timeWindowStart' | 'timeWindowEnd' | 'createdAt'
  >,
  now: Date = new Date()
): string {
  let start: Date | null = null;
  let end: Date | null = null;
  if (incident.timeWindowStart && incident.timeWindowEnd) {
    start = new Date(incident.timeWindowStart);
    end = new Date(incident.timeWindowEnd);
  }
  if (!start || !end || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    const created = new Date(incident.createdAt);
    const center = Number.isNaN(created.getTime()) ? now : created;
    start = new Date(center.getTime() - THIRTY_MIN);
    end = new Date(center.getTime() + THIRTY_MIN);
  }

  const clauses: string[] = [];
  if (incident.traceId) clauses.push(`trace:${quoteFieldValue(incident.traceId)}`);
  const services = incident.affectedServices ?? [];
  if (services.length === 1) clauses.push(`service:${quoteFieldValue(services[0])}`);
  else if (services.length > 1) {
    clauses.push(`service:(${services.map(quoteFieldValue).join(' OR ')})`);
  }

  const url = writeScopeToUrl(
    new URL('http://x/dashboard/logs'),
    {
      projectIds: incident.projectId ? [incident.projectId] : [],
      range: { kind: 'custom', from: start.toISOString(), to: end.toISOString() },
    },
    { explicitAll: true }
  );
  if (clauses.length > 0) url.searchParams.set('q', clauses.join(' '));
  return `/dashboard/logs?${url.searchParams.toString()}`;
}

export function buildTraceUrl(traceId: string, projectId: string | null): string {
  const base = `/dashboard/traces/${encodeURIComponent(traceId)}`;
  return projectId ? `${base}?project=${encodeURIComponent(projectId)}` : base;
}

export function buildPublishToStatusPageUrl(
  incident: Pick<
    IncidentListItem,
    'id' | 'projectId' | 'title' | 'severity' | 'description' | 'monitorId' | 'tlp'
  >,
  withheldNames: string[] = [],
  /** Whose risk score opened it, if one did. */
  score: string | null = null
): string {
  // A status page is public: nothing of a TLP:RED incident is filled in for it,
  // nor who a person with a score is, nor the link to what made a score.
  const view = outgoingView(incident, 'external');
  const severity =
    incident.severity === 'critical' ? 'critical' : incident.severity === 'high' ? 'major' : 'minor';
  const p = new URLSearchParams();
  p.set('tab', 'status-updates');
  p.set('create', '1');
  if (incident.projectId) p.set('project', incident.projectId);
  p.set('title', view.restricted || score === 'user' ? '' : withoutNames(view.title, withheldNames));
  p.set('severity', severity);
  p.set('message', view.restricted || score ? '' : withoutNames(view.description ?? '', withheldNames));
  if (incident.monitorId) p.set('monitorIds', incident.monitorId);
  p.set('sourceIncidentId', incident.id);
  return `/dashboard/uptime?${p.toString()}`;
}

// ---------------------------------------------------------------------------
// Detail view helpers
// ---------------------------------------------------------------------------

function humanize(value: string | null | undefined): string {
  if (!value) return 'none';
  return value.replace(/_/g, ' ');
}

function statusText(value: string | null | undefined): string {
  if (value && value in INCIDENT_STATUS_LABEL) return INCIDENT_STATUS_LABEL[value as IncidentStatus];
  return humanize(value);
}

function historyCount(metadata: Record<string, unknown> | null | undefined): string {
  const n = typeof metadata?.count === 'number' ? metadata.count : 0;
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'detection' : 'detections'}`;
}

function historyTitle(metadata: Record<string, unknown> | null | undefined): string {
  return typeof metadata?.title === 'string' ? metadata.title : 'another incident';
}

/** One sentence for a history row. Accepts both the old and the new action spellings. */
export function describeHistoryEntry(entry: Pick<IncidentHistoryEntry, 'action' | 'fieldName' | 'oldValue' | 'newValue' | 'metadata'>): string {
  switch (entry.action) {
    case 'created':
      return 'Incident created';
    case 'status_change':
    case 'status_changed': {
      const base = `Status changed from ${statusText(entry.oldValue)} to ${statusText(entry.newValue)}`;
      if (entry.metadata?.reason === 'recovered') return `${base} (recovered)`;
      if (entry.metadata?.reason === 'no_data') return `${base} (no data)`;
      return base;
    }
    case 'assignment_change':
    case 'assignee_changed':
      return entry.newValue ? 'Assignee changed' : 'Assignee removed';
    case 'severity_change':
    case 'severity_changed':
      return `Severity changed from ${humanize(entry.oldValue)} to ${humanize(entry.newValue)}`;
    case 'title_change':
      return 'Title changed';
    case 'description_change':
      return 'Description changed';
    case 'detections_added':
      if (entry.metadata?.reason !== 'risk_score') return `${historyCount(entry.metadata)} added`;
      // Written too when the threshold was crossed and nothing joined.
      if (entry.metadata.riskCrossed && !entry.metadata.count) return 'The risk score reached its threshold';
      return `${historyCount(entry.metadata)} added by the risk score`;
    case 'detections_moved':
      return `${historyCount(entry.metadata)} moved to another incident`;
    case 'merged':
      return `Merged "${historyTitle(entry.metadata)}" into this incident (${historyCount(entry.metadata)})`;
    case 'merged_into':
      return `Merged into "${historyTitle(entry.metadata)}"`;
    case 'priority_change':
      return `Priority changed from ${entry.oldValue ?? 'automatic'} to ${entry.newValue ?? 'automatic'}`;
    case 'tlp_change':
      if (entry.metadata?.reason === 'inherited') {
        const from = { split: 'the incident its detections were in', linked: 'an incident about the same entity' };
        // Members are not told of a link to an incident about a person.
        if (!entry.metadata.from) return `TLP:${entry.newValue} inherited from another incident`;
        return `TLP:${entry.newValue} inherited from ${from[entry.metadata.from as keyof typeof from] ?? 'the previous incident'}`;
      }
      return `TLP changed from ${entry.oldValue ? `TLP:${entry.oldValue}` : 'not set'} to ${entry.newValue ? `TLP:${entry.newValue}` : 'not set'}`;
    case 'reference_change':
      return entry.newValue ? 'Case reference changed' : 'Case reference removed';
    case 'field_changed': {
      const name = humanize(entry.fieldName);
      return `${name.charAt(0).toUpperCase()}${name.slice(1)} updated`;
    }
    default: {
      const text = humanize(entry.action);
      return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
    }
  }
}

/** "Ongoing" without an end, otherwise the largest whole unit (minutes, hours, days). */
export function formatIncidentDuration(start: string | Date, end: string | Date | null | undefined): string {
  if (!end) return 'Ongoing';
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'Ongoing';
  const mins = Math.floor(ms / 60000);
  const hours = Math.floor(ms / 3600000);
  const days = Math.floor(ms / 86400000);
  const unit = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
  if (days > 0) return unit(days, 'day');
  if (hours > 0) return unit(hours, 'hour');
  return unit(mins, 'minute');
}

const SOURCE_EVENT_TITLE: Record<IncidentSourceEvent['kind'], string> = {
  alert_trigger: 'Alert triggered',
  monitor_check: 'Monitor check failed',
  hardware_check: 'Hardware health changed',
  external_message: 'Message from the source',
};

/**
 * Body line of an alert, monitor or hardware timeline entry, or null when there is
 * nothing to add beyond the entry title (the server falls back to the title
 * itself when an event carries no summary).
 */
export function describeSourceEvent(event: IncidentSourceEvent): string | null {
  const title = SOURCE_EVENT_TITLE[event.kind].toLowerCase();
  const summary = event.summary?.trim();
  if (summary && summary.toLowerCase() !== title) return summary;

  const d = event.detail;
  if (!d) return null;
  if (event.kind === 'alert_trigger' && typeof d.logCount === 'number' && typeof d.threshold === 'number') {
    const window = typeof d.timeWindow === 'number' ? ` in ${d.timeWindow} min` : '';
    return `${d.logCount.toLocaleString('en-US')} ${d.logCount === 1 ? 'log' : 'logs'} against a threshold of ${d.threshold.toLocaleString('en-US')}${window}`;
  }
  if (event.kind === 'hardware_check' && Array.isArray(d.findings)) {
    const messages = d.findings
      .map((f) => (f && typeof f === 'object' ? (f as { message?: unknown }).message : null))
      .filter((m): m is string => typeof m === 'string' && m.trim() !== '');
    if (messages.length > 0) return messages.slice(0, 3).join('; ');
  }
  for (const key of ['error', 'message']) {
    const v = d[key];
    if (typeof v === 'string' && v.trim() && v.trim().toLowerCase() !== title) return v.trim();
  }
  return null;
}

// ---------------------------------------------------------------------------
// The timeline as it is read
// ---------------------------------------------------------------------------

export type TimelineRow =
  | Exclude<TimelineEntry, { kind: 'detection' }>
  /** Detections of one rule close to each other, newest first. */
  | { kind: 'detections'; id: string; time: string | Date; detections: DetectionEvent[] };

const FOLD_GAP_MS = 5 * 60 * 1000;

/**
 * Folds the detections one rule made close to each other. What people did or
 * said is never jumped over: a fold ends there, so the order stays true.
 */
export function foldTimeline(entries: TimelineEntry[], gapMs = FOLD_GAP_MS): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const open = new Map<string, DetectionEvent[]>();
  for (const entry of entries) {
    if (entry.kind !== 'detection') {
      open.clear();
      rows.push(entry);
      continue;
    }
    const d = entry.detection;
    const fold = open.get(d.ruleId);
    if (fold && ts(fold[fold.length - 1].time) - ts(d.time) <= gapMs) {
      fold.push(d);
      continue;
    }
    const detections = [d];
    open.set(d.ruleId, detections);
    rows.push({ kind: 'detections', id: entry.id, time: entry.time, detections });
  }
  return rows;
}

/** "in 3 s", "in 5 minutes": how long something went on. */
export function spanText(from: string | Date, to: string | Date): string {
  const ms = Math.abs(ts(to) - ts(from));
  if (ms < 1000) return 'in the same second';
  if (ms < 60_000) return `in ${Math.round(ms / 1000)} s`;
  return `in ${formatIncidentDuration(new Date(0), new Date(ms))}`;
}

const times = (n: number) => (n === 1 ? 'once' : `${n.toLocaleString('en-US')} times`);

function listed(names: string[], max = 3): string {
  const shown = names.slice(0, max);
  const more = names.length - shown.length;
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : (shown[0] ?? '');
}

function ruleNoun(rules: IncidentDetectionSummary['rules']): string {
  const detectors = rules.filter((r) => r.sourceKind === 'detector').length;
  if (detectors === rules.length) return 'detectors';
  return detectors > 0 ? 'rules and detectors' : 'rules';
}

/** What happened, in one or two sentences, from what the incident has. */
export function incidentStory(
  incident: Pick<IncidentListItem, 'source' | 'sourceRef' | 'createdAt' | 'resolvedAt' | 'timeWindowStart' | 'timeWindowEnd'>,
  summary?: IncidentDetectionSummary,
  events: IncidentSourceEvent[] = [],
  /** How many detections there are when the reader may not see them. */
  withheld: number | null = null
): string {
  const parts: string[] = [];
  const rules = summary?.rules ?? [];
  const name = incident.sourceRef?.name ? ` "${incident.sourceRef.name}"` : '';
  if (withheld !== null) parts.push(`${withheld.toLocaleString('en-US')} ${withheld === 1 ? 'detection' : 'detections'} so far.`);
  else if (summary && rules.length > 0) {
    const what = rules.length === 1 ? `"${rules[0].title}"` : `${rules.length.toLocaleString('en-US')} ${ruleNoun(rules)}`;
    const { timeWindowStart: from, timeWindowEnd: to } = incident;
    const span = summary.total > 1 && from && to ? ` ${spanText(from, to)}` : '';
    const services = listed(summary.services.map((s) => s.name));
    parts.push(`${what} fired ${times(summary.total)}${span}${services ? ` on ${services}` : ''}.`);
  } else if (incident.source === 'alert') parts.push(name ? `The alert${name} fired.` : 'An alert fired.');
  else if (incident.source === 'monitor') parts.push(name ? `The monitor${name} failed its checks.` : 'A monitor failed its checks.');
  else if (incident.source === 'hardware') parts.push(name ? `The hardware of${name} needs attention.` : 'The hardware of a host needs attention.');
  else if (incident.source === 'external') parts.push(name ? `Reported by${name}.` : 'Reported by an external tool.');
  else if (incident.source === 'manual') parts.push('Opened by hand.');
  else parts.push('No detections are left in this incident.');

  const newest = [...events].sort((a, b) => ts(b.time) - ts(a.time))[0];
  const said = newest ? describeSourceEvent(newest) : null;
  if (said) parts.push(/[.!?]$/.test(said) ? said : `${said}.`);
  if (incident.resolvedAt) parts.push(`It was over after ${formatIncidentDuration(incident.createdAt, incident.resolvedAt)}.`);
  return parts.join(' ');
}

/** The description an alert writes for a count of logs is what the sentence of the page says. */
export function isAlertCount(description: string): boolean {
  return /^[\d,]+ matching logs in the last [\d,]+ minutes \(threshold [\d,]+\)$/.test(description.trim());
}

/** The description grouping writes, "Rules: A, B and 2 more.", says nothing the page does not. */
export function isListOfRules(description: string, titles: string[]): boolean {
  const list = /^Rules?: (.+)\.$/s.exec(description.trim())?.[1];
  if (!list || titles.length === 0) return false;
  let rest = list;
  for (const title of [...titles].sort((a, b) => b.length - a.length)) rest = rest.split(title).join('');
  return /^[, ]*(and \d+ more)?$/.test(rest);
}
