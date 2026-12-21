/** Length limits of the messaging services: the text is cut, the link never. */
import type { Severity } from '@logtide/shared';
import type { ChannelMessage } from '../../webhooks/types.js';

const ELLIPSIS = '...';

/** At most `max` UTF-16 units (never fewer than the characters a service counts). */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= ELLIPSIS.length) return '';
  // A surrogate pair is not split in half.
  return `${text.slice(0, max - ELLIPSIS.length).replace(/[\ud800-\udbff]$/, '')}${ELLIPSIS}`;
}

export function truncateBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  const bytes = Buffer.from(text);
  let end = max - ELLIPSIS.length;
  // Step back off the continuation bytes of a character that would be cut.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString('utf8')}${ELLIPSIS}`;
}

export function severityLabel(severity: Severity | undefined): string {
  return severity ? severity[0].toUpperCase() + severity.slice(1) : '';
}

/** Body and severity line. */
export function messageText(message: ChannelMessage): string {
  const severity = message.severity ? `Severity: ${severityLabel(message.severity)}` : '';
  return [message.body, severity].filter(Boolean).join('\n');
}

/** `text` followed by the whole link, within `max`. */
export function withLink(text: string, link: string | undefined, max: number): string {
  if (!link || link.length > max) return truncate(text, max);
  const head = truncate(text, max - link.length - 2);
  return head ? `${head}\n\n${link}` : link;
}

export function parseJson(body: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(body);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;
