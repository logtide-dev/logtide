import { domainToASCII, domainToUnicode } from 'node:url';
import { parse } from 'tldts';

/** Registries that publish no expiry (or refuse to answer): the date is typed by hand. */
const NO_EXPIRY_TLDS = new Set(['at', 'au', 'be', 'ch', 'de', 'es', 'eu', 'nl']);

const LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;
/** The registrable part goes to registries, so it is plain letters, digits and hyphens. */
const REGISTRABLE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

export type NormalizedDomain =
  | { ok: true; domain: string; unicode: string; reduced: boolean }
  | { ok: false; error: string };

const refuse = (error: string): NormalizedDomain => ({ ok: false, error });

/**
 * Reduces what a user typed to the registrable domain (Public Suffix List,
 * offline), lower case and punycode, so every spelling is one monitor target
 * and one registry lookup.
 */
export function normalizeDomain(input: string): NormalizedDomain {
  const typed = input.trim().replace(/\.$/, '');
  if (!typed || typed.length > 253 || /[\s/\\:?#@%[\]]/.test(typed)) {
    return refuse('Enter a domain name such as example.com, without scheme, port or path');
  }
  const host = domainToASCII(typed);
  if (!host || !host.split('.').every((label) => LABEL.test(label))) {
    return refuse('This is not a valid domain name');
  }
  const parsed = parse(host, { extractHostname: false, allowPrivateDomains: false });
  if (parsed.isIp || !parsed.isIcann || !parsed.domain || !REGISTRABLE.test(parsed.domain)) {
    return refuse('Enter a registered domain under a public extension, such as example.com');
  }
  return {
    ok: true,
    domain: parsed.domain,
    unicode: domainToUnicode(parsed.domain),
    reduced: parsed.domain !== host,
  };
}

export function topLevel(domain: string): string {
  return domain.slice(domain.lastIndexOf('.') + 1);
}

export function requiresManualDate(domain: string): boolean {
  return NO_EXPIRY_TLDS.has(topLevel(domain));
}
