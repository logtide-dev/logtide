import type { Updateable } from 'kysely';
import type { IncidentsTable } from '../../../database/types.js';
import { storableText } from '../../log-pipeline/field-values.js';
import { highestSeverity, isMoreSevere } from './thresholds.js';
import type { DetectionRow, IncidentDbRow } from './store.js';

const MAX_LISTED = 200;
const MAX_TITLE = 500;
const TITLES_IN_DESCRIPTION = 3;

const byTime = (a: Date, b: Date) => a.getTime() - b.getTime();

function union(...lists: (string[] | null | undefined)[]): string[] | null {
  const all = new Set<string>();
  for (const list of lists) for (const item of list ?? []) if (item) all.add(item);
  return all.size > 0 ? [...all].slice(0, MAX_LISTED) : null;
}

/** What a set of detections says about its incident. Windows are log times, the last event is an arrival. */
export function summarize(rows: DetectionRow[]) {
  const logTimes = rows.map((r) => new Date(r.log_time ?? r.time)).sort(byTime);
  const arrivals = rows.map((r) => new Date(r.time)).sort(byTime);
  return {
    severity: highestSeverity(rows.map((r) => r.severity)),
    time_window_start: logTimes[0],
    time_window_end: logTimes[logTimes.length - 1],
    last_event_at: arrivals[arrivals.length - 1],
    affected_services: union(rows.map((r) => r.service)),
    mitre_tactics: union(...rows.map((r) => r.mitre_tactics)),
    mitre_techniques: union(...rows.map((r) => r.mitre_techniques)),
  };
}

const latest = (a: Date | string | null, b: Date) => (a && new Date(a) > b ? new Date(a) : b);
const earliest = (a: Date | string | null, b: Date) => (a && new Date(a) < b ? new Date(a) : b);

/** Columns of a locked incident after `rows` joined it. A severity set by hand stays. */
export function withDetections(incident: IncidentDbRow, rows: DetectionRow[]): Updateable<IncidentsTable> {
  const added = summarize(rows);
  return {
    detection_count: incident.detection_count + rows.length,
    time_window_start: earliest(incident.time_window_start, added.time_window_start),
    time_window_end: latest(incident.time_window_end, added.time_window_end),
    last_event_at: latest(incident.last_event_at, added.last_event_at),
    affected_services: union(incident.affected_services, added.affected_services),
    mitre_tactics: union(incident.mitre_tactics, added.mitre_tactics),
    mitre_techniques: union(incident.mitre_techniques, added.mitre_techniques),
    ...(!incident.manual_severity &&
      isMoreSevere(added.severity, incident.severity) && { severity: added.severity }),
  };
}

/** "Rules: A, B, C and 2 more." from titles in order of importance. */
export function describeRules(titles: string[]): string {
  const distinct = [...new Set(titles)];
  const shown = distinct.slice(0, TITLES_IN_DESCRIPTION);
  const more = distinct.length - shown.length;
  return `${distinct.length === 1 ? 'Rule' : 'Rules'}: ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
}

function whoIs(row: DetectionRow): string {
  const value = row.primary_entity_value ?? '';
  const hashed = /^\[HASH:([0-9a-f]+)\]$/.exec(value);
  return hashed ? `hidden value ${hashed[1].slice(0, 8)}` : value;
}

/** What a campaign is made of, for its title. */
export function crowdOf(rows: Pick<DetectionRow, 'primary_entity_type'>[]): string {
  const types = new Set(rows.map((r) => r.primary_entity_type));
  if (types.size !== 1) return 'sources';
  return { ip: 'addresses', user: 'users', host: 'hosts', service: 'services' }[[...types][0] ?? 'service'];
}

export function titleFor(first: DetectionRow, opts: { campaign: string | null; publicAddress: boolean }): string {
  const who = whoIs(first);
  let title: string;
  if (opts.campaign) title = `${first.rule_title} ${opts.campaign === 'addresses' || opts.campaign === 'sources' ? 'from' : 'on'} many ${opts.campaign}`;
  else if (opts.publicAddress) title = `Suspicious activity from ${who}`;
  else if (first.primary_entity_type === 'ip') title = `${first.rule_title} from ${who}`;
  else if (first.primary_entity_type === 'user') title = `${first.rule_title}: user ${who}`;
  else if (first.primary_entity_type === 'host') title = `${first.rule_title} on ${who}`;
  else title = `${first.rule_title} in ${first.service}`;
  // Titles end up in mail subjects.
  // eslint-disable-next-line no-control-regex
  title = title.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return title.length > MAX_TITLE ? `${storableText(title.slice(0, MAX_TITLE - 3))}...` : title;
}
