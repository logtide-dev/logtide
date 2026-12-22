/**
 * Keeps secrets out of everything about a delivery that is stored as text or
 * returned by the API: errors, response excerpts, addresses.
 */
import { reduceUrlToHost } from '../notification-channels/serialize.js';

const SECRET_HEADER = /auth|token|key|secret|password|cookie|sig/i;
const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/g;

/** Replace every secret, as written and URL encoded, with `***`. */
export function scrub(text: string, secrets: string[]): string {
  return secrets
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .reduce((out, s) => out.split(s).join('***').split(encodeURIComponent(s)).join('***'), text);
}

/** The secrets a stored delivery carries: in its address, headers and payload. */
export function deliverySecrets(delivery: { url: string; metadata: unknown }): string[] {
  const secrets: string[] = [];
  const meta = (delivery.metadata ?? {}) as Record<string, unknown>;

  if (typeof meta.signingSecret === 'string') secrets.push(meta.signingSecret);

  for (const [name, value] of Object.entries((meta.headers ?? {}) as Record<string, string>)) {
    // Short harmless values ("prod", "json") would blank out ordinary words.
    if (typeof value !== 'string' || !(SECRET_HEADER.test(name) || value.length >= 16)) continue;
    secrets.push(value);
    const credential = value.split(' ')[1];
    if (credential) secrets.push(credential);
  }

  const routingKey = (meta.payload as Record<string, unknown> | undefined)?.routing_key;
  if (typeof routingKey === 'string') secrets.push(routingKey);

  try {
    const url = new URL(delivery.url);
    secrets.push(url.password, url.username);
    // Path tokens (Slack, Discord) and signed queries (Teams): long parts only.
    secrets.push(...url.pathname.split('/').filter((part) => part.length >= 16));
    secrets.push(...[...url.searchParams.values()].filter((value) => value.length >= 6));
    if (url.pathname.length > 16) secrets.push(url.pathname);
  } catch {
    // Not an address: nothing to take from it.
  }

  return secrets.filter(Boolean);
}

/** A stored text made safe to show: known secrets out, addresses cut to their host. */
export function redactText<T extends string | null | undefined>(text: T, secrets: string[]): T {
  if (!text) return text;
  return scrub(text.replace(URL_IN_TEXT, (url) => reduceUrlToHost(url) || '***'), secrets) as T;
}
