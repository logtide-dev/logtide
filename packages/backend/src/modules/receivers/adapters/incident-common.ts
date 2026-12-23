/** What the incident templates share. Every string here comes from outside and is not trusted. */
import { createHash } from 'node:crypto';
import type { Severity } from '@logtide/shared';
import { storableText } from '../../log-pipeline/field-values.js';
import { addressKind, parseAddress } from '../../siem/grouping/address.js';
import type { ExternalEntity } from './types.js';

export const MAX_TITLE = 300;
export const MAX_DESCRIPTION = 2000;
const MAX_LINK = 2000;
const MAX_KEY = 500;
const MAX_ENTITY = 256;

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Plain text on one line, without control characters or the ones that reorder text; null when empty. */
export function cleanLine(value: unknown, max: number): string | null {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return null;
  const text = storableText(String(value).slice(0, max * 4))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > max ? storableText(`${text.slice(0, max - 3)}...`) : text;
}

/** Only http and https, as the URL parser writes it; anything else is no link. */
export function safeLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_LINK) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    url.username = '';
    url.password = '';
    return url.href.length <= MAX_LINK ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A key that fits in an index, however long the source made it. */
export function safeKey(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = storableText(String(value)).trim();
  if (!text) return null;
  return text.length <= MAX_KEY ? text : `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

const SEVERITY_WORDS: Record<string, Severity> = {
  critical: 'critical', crit: 'critical', fatal: 'critical', emergency: 'critical', disaster: 'critical',
  high: 'high', error: 'high', page: 'high', major: 'high',
  medium: 'medium', warning: 'medium', warn: 'medium', average: 'medium', moderate: 'medium',
  low: 'low', minor: 'low',
  informational: 'informational', info: 'informational', information: 'informational', none: 'informational', ok: 'informational',
};

export function severityFrom(value: unknown, map?: Record<string, Severity>): Severity | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const word = String(value).trim().toLowerCase();
  for (const [key, severity] of Object.entries(map ?? {})) if (key.toLowerCase() === word) return severity;
  return Object.hasOwn(SEVERITY_WORDS, word) ? SEVERITY_WORDS[word] : null;
}

export function entityOf(type: ExternalEntity['type'], value: unknown): ExternalEntity | undefined {
  const text = cleanLine(value, MAX_ENTITY);
  return text ? { type, value: text } : undefined;
}

/** `host:port` of a label like Prometheus's instance, as a public or private address or a host name. */
export function entityOfInstance(value: unknown): ExternalEntity | undefined {
  const text = cleanLine(value, MAX_ENTITY);
  if (!text) return undefined;
  const bare = text.replace(/^\[(.*)\](:\d+)?$/, '$1').replace(/^([^:]+):\d{1,5}$/, '$1');
  const address = parseAddress(bare);
  if (address) return addressKind(address) === 'nobody' ? undefined : { type: 'ip', value: address };
  return { type: 'host', value: bare };
}

export function dateOf(value: unknown): Date | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const date = new Date(value);
  // Alertmanager and Grafana write year 1 for "not ended".
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1970 ? undefined : date;
}
