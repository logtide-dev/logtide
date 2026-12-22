/**
 * Keeps secrets out of everything about a delivery that is stored as text or
 * returned by the API: errors, response excerpts, addresses.
 */
import { reduceUrlToHost } from '../notification-channels/serialize.js';

const SECRET_HEADER = /auth|token|key|secret|password|cookie|sig/i;
/** Stored replies and errors were cut at this length, sometimes through a secret. */
const CUT_AT = 500;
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
    if (typeof value !== 'string' || value.length < 4) continue;
    if (!(SECRET_HEADER.test(name) || value.length >= 16)) continue;
    secrets.push(value);
    const credential = value.split(' ')[1];
    if (credential && credential.length >= 4) secrets.push(credential);
  }

  const routingKey = (meta.payload as Record<string, unknown> | undefined)?.routing_key;
  if (typeof routingKey === 'string') secrets.push(routingKey);

  try {
    const url = new URL(delivery.url);
    // A short user name ("api") is an ordinary word.
    secrets.push(...[url.password, url.username].filter((part) => part.length >= 6));
    // Path tokens (Slack, Discord): long parts, and shorter ones that do not read as words.
    secrets.push(...url.pathname.split('/').filter(looksSecret));
    secrets.push(...[...url.searchParams.values()].filter((value) => value.length >= 6));
    if (url.pathname.length >= 8) secrets.push(url.pathname);
  } catch {
    // Not an address: nothing to take from it.
  }

  return secrets.filter(Boolean);
}

function looksSecret(part: string): boolean {
  if (part.length >= 16) return true;
  return part.length >= 6 && (/\d/.test(part) || (/[a-z]/.test(part) && /[A-Z]/.test(part)));
}

/**
 * How much of the beginning of `secret` ends `text`, at most CUT_AT characters,
 * in one pass over each (Knuth-Morris-Pratt).
 */
function endingWith(text: string, secret: string): number {
  const start = secret.slice(0, Math.min(secret.length - 1, CUT_AT));
  const back = new Array<number>(start.length).fill(0);
  for (let i = 1, k = 0; i < start.length; i++) {
    while (k > 0 && start[i] !== start[k]) k = back[k - 1];
    if (start[i] === start[k]) k++;
    back[i] = k;
  }
  let matched = 0;
  for (let i = Math.max(0, text.length - start.length); i < text.length; i++) {
    while (matched > 0 && text[i] !== start[matched]) matched = back[matched - 1];
    if (text[i] === start[matched]) matched++;
  }
  return matched;
}

/** Mask the beginning of a secret left at the very end of a cut text. */
function maskCutSecret(text: string, secrets: string[]): string {
  if (text.length < CUT_AT) return text;
  let longest = 0;
  for (const secret of secrets) longest = Math.max(longest, endingWith(text, secret));
  return longest > 3 ? `${text.slice(0, -longest)}***` : text;
}

/**
 * The end of a text that was read only in part may hold the beginning of a
 * secret, which no replacement finds: as much as the longest one could take,
 * written or URL encoded, is dropped. Call it after the redaction.
 */
export function dropCutTail(text: string, secrets: string[]): string {
  const longest = secrets.reduce((max, s) => Math.max(max, s.length, encodeURIComponent(s).length), 0);
  return text.slice(0, Math.max(0, text.length - Math.max(longest, 256)));
}

/** A stored text made safe to show: known secrets out, addresses cut to their host. */
export function redactText<T extends string | null | undefined>(text: T, secrets: string[]): T {
  if (!text) return text;
  const whole = maskCutSecret(text, secrets);
  return scrub(whole.replace(URL_IN_TEXT, (url) => reduceUrlToHost(url) || '***'), secrets) as T;
}
