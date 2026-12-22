import type { DetectionEvent } from '@logtide/shared';
import { logLink } from './log-link';

/**
 * Link to the incidents inbox restricted to Sigma-sourced incidents.
 * `source=sigma` always comes first, then the given filters.
 */
export function incidentsLink(filter: {
  ruleId?: string;
  service?: string;
  technique?: string;
}): string {
  const params = new URLSearchParams();
  params.set('source', 'sigma');
  if (filter.ruleId) params.set('ruleId', filter.ruleId);
  if (filter.service) params.set('service', filter.service);
  if (filter.technique) params.set('technique', filter.technique);
  return `/dashboard/incidents?${params.toString()}`;
}

/**
 * Where a detection row leads: its incident when it has one, otherwise the
 * log that matched. Null when there is nothing to open.
 */
export function detectionLink(
  d: Pick<DetectionEvent, 'incidentId' | 'logId' | 'projectId' | 'time'>
): string | null {
  if (d.incidentId) return `/dashboard/incidents/${encodeURIComponent(d.incidentId)}`;
  if (!d.logId) return null;
  return logLink({ logId: d.logId, projectId: d.projectId, time: d.time });
}
