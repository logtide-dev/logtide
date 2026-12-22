import { createConnection, isIP } from 'node:net';
import { parseRegistryDate, UNAVAILABLE, type RegistryVerdict } from './verdict.js';

/*
 * Every pattern anchored with `^` indents with [ \t] only: \s would also eat
 * newlines and make a page of blank lines quadratic.
 */

/** Registry expiry labels, most specific first. Registrar dates are not registry dates. */
const EXPIRY_LABELS = [
  'registry expiry date',
  'expire date',
  'expiry date',
  'expiration date',
  'expiration time',
  'paid-till',
  'expires on',
  'expires',
  'expire',
  'renewal date',
  'record expires on',
];

/** The value of each expiry line, labels first, then the formats of the Japanese registry. */
const EXPIRY_LINES = [
  // Some registries pad the label with dots: "Expires on..............:".
  ...EXPIRY_LABELS.map((label) => new RegExp(`^[ \\t]*${label}\\.*[ \\t]*:(.*)$`, 'im')),
  /^\[有効期限\](.*)$/m,
  /^\[状態\][ \t]*Connected \((.*)\)/m,
];

/** The line naming the domain a record is about. */
const DOMAIN_LINE =
  /^[ \t]*(?:(?:\*\*[ \t]*)?domain(?: name)?[ \t]*:|(?:[a-z]\.[ \t]*)?\[(?:domain name|ドメイン名)\])[ \t]*(\S+)/gim;

const REFUSAL = /not permitted|limit exceeded|rate limit|quota|too many (requests|queries|connections)|access denied|try again later/i;
const NOT_FOUND =
  /^[ \t]*(no match\b|domain not found|not found\b|no data found|no entries found|no object found|status:[ \t]*(available|free)[ \t]*$)/im;
const RECORD_EVIDENCE =
  /^[ \t]*(domain status|status|eppstatus|nserver|name server|name servers|nameservers|registrar)[ \t]*:/im;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function parseWhois(text: string, domain: string): RegistryVerdict {
  // The domain the record is about: it must be the one that was asked.
  const names = [...text.matchAll(DOMAIN_LINE)].map((m) => m[1].toLowerCase().replace(/\.$/, ''));
  const namedLine = new RegExp(`^[ \\t]*${escapeRegExp(domain)}\\.?[ \\t]*$`, 'im');
  const mine = names.length > 0 ? names.every((n) => n === domain) : namedLine.test(text);

  if (mine) {
    for (const pattern of EXPIRY_LINES) {
      const line = pattern.exec(text);
      if (!line) continue;
      const expiresAt = parseRegistryDate(line[1]);
      return expiresAt ? { kind: 'ok', expiresAt } : UNAVAILABLE;
    }
  }
  if (NOT_FOUND.test(text)) return { kind: 'not_found' };
  if (mine && RECORD_EVIDENCE.test(text)) return { kind: 'not_published' };
  return { kind: 'unavailable', refused: REFUSAL.test(text) };
}

/** A public hostname: dotted, alphabetic extension, never an address or an internal name. */
const SERVER_NAME = /^([a-z0-9-]+\.)+(?!(local|localhost|internal|lan|corp)$)[a-z]{2,}$/i;

/** The WHOIS server IANA lists for an extension; null when it lists none, undefined when unreadable. */
export function parseIanaWhois(text: string): string | null | undefined {
  if (!/^domain:/im.test(text)) return undefined;
  const server = /^whois:[ \t]*(\S*)/im.exec(text)?.[1];
  if (!server) return null;
  return isIP(server) === 0 && SERVER_NAME.test(server) ? server.toLowerCase() : undefined;
}

/** One WHOIS query on an already validated address, bounded in time and size. */
export function whoisExchange(
  address: string,
  port: number,
  query: string,
  limits: { timeoutMs: number; maxBytes: number }
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: address, port });
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = (error: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error('WHOIS query timed out')), limits.timeoutMs);
    socket.on('connect', () => socket.write(`${query}\r\n`));
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limits.maxBytes) return fail(new Error('WHOIS answer too large'));
      chunks.push(chunk);
    });
    socket.on('end', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    socket.on('error', fail);
  });
}
