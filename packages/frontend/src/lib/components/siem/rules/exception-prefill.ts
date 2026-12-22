import type { ExceptionCondition, SigmaPreviewSample, SigmaSampleLog } from '@logtide/shared';

export interface ExceptionPrefill {
  conditions: ExceptionCondition[];
  reason?: string;
}

const equals = (field: string, value: string): ExceptionCondition => ({ field, operator: 'equals', values: [value] });

/** Addresses that many machines share, or that are behind a proxy. */
const PRIVATE_IP = /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd]|fe80:)/i;

/** A match of the preview, or a detection: its service, and the address and user it is about. */
export function prefillFromMatch(match: Pick<SigmaPreviewSample, 'service' | 'entities'>): ExceptionPrefill {
  const entities = match.entities ?? [];
  const conditions = match.service ? [equals('service', match.service)] : [];
  // As grouping chooses them: the public address wins over the others.
  const ips = entities.filter((e) => e.type === 'ip');
  const ip = ips.find((e) => !PRIVATE_IP.test(e.value)) ?? ips[0];
  const user = entities.find((e) => e.type === 'user');
  if (ip) conditions.push(equals('entity.ip', ip.value));
  if (user) conditions.push(equals('entity.user', user.value));
  const host = entities.find((e) => e.type === 'host');
  if (!ip && !user && host) conditions.push(equals('entity.host', host.value));
  return { conditions };
}

/** Field names that say who or where, as opposed to what happened. */
const IDENTITY_KEY = /(^|[._-])(ip|user|username|user_id|email|host|hostname|account)$/i;
const FIELD = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

/** A saved sample: its service, and the fields that name an address, a user or a host. */
export function prefillFromSample(log: SigmaSampleLog): ExceptionPrefill {
  const conditions = log.service ? [equals('service', log.service)] : [];
  for (const [key, value] of Object.entries(log.metadata ?? {})) {
    if (conditions.length >= 3) break;
    if (!FIELD.test(key) || !IDENTITY_KEY.test(key)) continue;
    if (typeof value === 'string' && value) conditions.push(equals(key, value));
  }
  return { conditions };
}
