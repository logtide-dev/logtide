import type { ReceiverIncidentMapping } from '@logtide/shared';
import { getPath } from './generic.js';
import {
  cleanLine,
  entityOf,
  entityOfInstance,
  MAX_DESCRIPTION,
  MAX_TITLE,
  safeKey,
  safeLink,
  severityFrom,
} from './incident-common.js';
import type { AdapterReceiverInfo, ExternalIncidentMessage } from './types.js';

const RESOLVED = ['resolved', 'resolve', 'ok', 'closed', 'recovery', 'recovered', 'up', 'normal', 'inactive'];

/** The incident a payload stands for, or why there is none. */
export function genericIncident(
  payload: Record<string, unknown>,
  mapping: ReceiverIncidentMapping,
  receiver: AdapterReceiverInfo
): ExternalIncidentMessage | { missing: string } {
  const read = (path: string | undefined) => (path ? getPath(payload, path) : undefined);
  const title = cleanLine(read(mapping.title), MAX_TITLE);
  if (!title) return { missing: `no title at "${mapping.title}"` };
  const key = safeKey(read(mapping.key));
  if (!key) return { missing: `no key at "${mapping.key}"` };

  const state = String(read(mapping.status) ?? '').trim().toLowerCase();
  const resolved = (mapping.resolvedValues ?? RESOLVED).some((v) => v.toLowerCase() === state);
  const entityType = mapping.entityType ?? 'host';
  const entity = read(mapping.entity);
  return {
    key,
    status: resolved ? 'resolved' : 'open',
    severity: severityFrom(read(mapping.severity), mapping.severityMap) ?? 'medium',
    title,
    description: cleanLine(read(mapping.description), MAX_DESCRIPTION) ?? undefined,
    entity: entityType === 'ip' ? entityOfInstance(entity) : entityOf(entityType, entity),
    link: safeLink(read(mapping.link)),
    occurredAt: receiver.receivedAt ?? new Date(),
  };
}
