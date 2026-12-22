/**
 * The incident list as CSV. Every row goes through the outgoing view, so a
 * TLP:RED incident is one line with its label and link.
 */
import { suggestedPriority, type IncidentListItem } from '@logtide/shared';
import { getFrontendUrl } from '../../lib/email-templates.js';
import { outgoingView } from './outgoing.js';

export const CSV_MAX_ROWS = 10_000;

const HEADERS = [
  'id',
  'tlp',
  'title',
  'link',
  'priority',
  'severity',
  'status',
  'source',
  'project',
  'assignee',
  'services',
  'case reference',
  'detections',
  'created',
  'last event',
  'resolved',
];

/**
 * A spreadsheet runs a cell that starts like a formula, whatever quotes are
 * around it: such a text gets an apostrophe in front.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && /^\s*[=+\-@\t\r\n＝＋－＠]/.test(text)) text = `'${text}`;
  return /[",;\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const iso = (value: Date | string | null): string | null => (value ? new Date(value).toISOString() : null);

function row(incident: IncidentListItem): unknown[] {
  const view = outgoingView(incident, 'external');
  const link = `${getFrontendUrl()}${view.link}`;
  if (view.restricted) {
    return HEADERS.map((header) =>
      header === 'id' ? view.id : header === 'tlp' ? view.tlp : header === 'title' ? view.title : header === 'link' ? link : null
    );
  }
  return [
    view.id,
    view.tlp,
    view.title,
    link,
    view.priority ?? suggestedPriority(incident.severity),
    view.severity,
    view.status,
    incident.source,
    incident.project?.name,
    incident.assignee?.name,
    view.affectedServices?.join(', '),
    view.caseReference,
    incident.detectionCount,
    iso(incident.createdAt),
    iso(incident.lastEventAt),
    iso(incident.resolvedAt),
  ];
}

export function incidentsCsv(incidents: IncidentListItem[]): string {
  return [HEADERS, ...incidents.map(row)].map((cells) => cells.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
