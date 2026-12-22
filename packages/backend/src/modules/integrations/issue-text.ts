/**
 * Title and body proposed for the issue of an error group. The person sees and
 * edits both before anything is sent.
 *
 * The body carries no log metadata. Everything that comes from the error sits
 * in fenced code blocks, where no tracker reads mentions or markup; addresses,
 * emails, home folder names, query strings and what looks like a credential are
 * taken out. This is a safety net: the person still has to read the text.
 */
import { isIP } from 'node:net';
import { BUILTIN_CONTENT_RULES, BUILTIN_FIELD_RULES } from '../pii-masking/built-in-rules.js';

export const MAX_TITLE = 200;
export const MAX_BODY = 30_000;
const MAX_STACK_LINES = 30;
const MAX_LINE = 500;
const MAX_MESSAGE = 4_000;
const MAX_SERVICES = 20;

export interface IssueDraftInput {
  type: string;
  message: string | null;
  firstSeen: Date;
  lastSeen: Date;
  occurrences: number;
  services: string[];
  /** Of the latest event, top first. */
  stack: string[];
  /** Page of the error in LogTide, when the public address is known. */
  url: string | null;
}

/** How much past a cut is still looked at, so that a secret across it is whole. */
const LOOKAHEAD = 4_096;

const FIELD_NAMES = BUILTIN_FIELD_RULES.flatMap((rule) => rule.fieldNames)
  // `pass` needs a word boundary, `authorization` has its own rule.
  .filter((name) => name !== 'pass' && name !== 'authorization');

/** `name = value`, `"name": "value"`, `DB_PASSWORD: value` and the like. */
const NAMED_SECRET = new RegExp(
  '([A-Za-z0-9_.-]{0,40}?(?:' +
    [...FIELD_NAMES, 'pwd', 'api[_-]key', 'private[_-]key', 'access[_-]?key', 'credentials?', 'session[_-]?id', '(?<![A-Za-z])pass'].join('|') +
    ')(?:\\\\?["\'])?\\s{0,5}(?:=>|=|:)\\s{0,5})' +
    '(?:\\\\"[^"\\r\\n]*"?|"(?:\\\\.|[^"\\\\\\r\\n])*"?|\'[^\'\\r\\n]*\'?|[^\\s,;&"\'<>(){}\\[\\]]+)',
  'gi'
);

/** Where a query string ends: what follows, like `:12:5)`, is kept. */
const QUERY = `[^\\s"'<>]*?(?=(?::\\d{1,9}){0,2}\\)?[,;]?(?=[\\s"'<>]|$)|["'<>\\s]|$)`;
const URL_QUERY = new RegExp(`\\b([a-z][a-z0-9+.-]{0,30}://[^\\s"'<>?#]{0,2000})[?#]${QUERY}`, 'gim');
const PATH_QUERY = new RegExp(`((?:^|[\\s"'(=])/[^\\s"'<>?#]{0,500})\\?[^\\s"'<>=]{0,200}=${QUERY}`, 'gm');

const BUILTIN = BUILTIN_CONTENT_RULES.filter((rule) => ['api_key', 'credit_card', 'ssn'].includes(rule.name));

export function redact(text: string): string {
  let out = text
    // Credentials in an address: the password may hold `/` and `@`.
    .replace(/([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s"'<>/:@]{0,256}:(?!\d{1,5}(?:[/?#]|$))[^\s"'<>]{0,1000}@/gi, '$1[redacted]@')
    .replace(/(:\/\/)[^/\s"'<>]{1,1000}@/g, '$1[redacted]@')
    .replace(URL_QUERY, '$1')
    .replace(PATH_QUERY, '$1')
    .replace(/\b((?:proxy-)?authorization\\?["']?\s{0,5}[:=]\s{0,5})[^\r\n]+/gi, '$1[redacted]')
    .replace(/\b((?:set-)?cookie\\?["']?\s{0,5}[:=]\s{0,5})[^\r\n]+/gi, '$1[redacted]')
    // A word after these is a credential when it does not read like a word.
    .replace(/\b([Bb]earer|BEARER)\s+(?=[\w.~+/=-]{0,200}?[0-9A-Z.])[\w.~+/=-]{8,}/g, '$1 [redacted]')
    .replace(/\b([Bb]asic|BASIC)\s+(?=[A-Za-z0-9+/]{0,200}?[0-9A-Z+/=])[A-Za-z0-9+/=]{8,}/g, '$1 [redacted]')
    .replace(/\beyJ[\w-]{1,2000}\.[\w-]{1,4000}\.[\w-]{0,2000}/g, '[token]')
    .replace(/\b(?:gh[pousr]_|github_pat_|xox[abprs]-|sk_live_|sk-|lin_api_)[A-Za-z0-9_-]{10,}/g, '[token]')
    .replace(/\b(?:AKIA|ASIA|AIDA|AROA|ANPA|ANVA|ABIA|ACCA)[A-Z0-9]{16}\b/g, '[aws key]');
  for (const rule of BUILTIN) out = out.replace(rule.pattern, rule.redactLabel);
  return (
    out
      .replace(NAMED_SECRET, '$1[redacted]')
      // Also percent encoded, and with letters of any alphabet.
      .replace(
        /(?<![\p{L}\p{M}\p{N}._+-])[\p{L}\p{M}\p{N}._%+-]{1,64}(?:@|%40)(?:[\p{L}\p{M}\p{N}-]{1,63}\.){1,8}(?:xn--[A-Za-z0-9-]{2,59}|\p{L}{2,63})/gu,
        '[email]'
      )
      // Home folders name their owner; on Windows the name can have spaces.
      .replace(
        /((?:[A-Za-z]:[\\/]{1,4}[Uu]sers|\\{1,4}Users)[\\/]{1,4})(?:[^\\/\r\n"':<>|]{1,64}(?=[\\/"':\r\n])|[^\\/\s"':<>|]{1,64})/g,
        '$1[user]'
      )
      .replace(/(\/home\/|\/Users\/)(?!\[user\])[^/\\\s:"']{1,64}/g, '$1[user]')
      .replace(/\b(ip|ec2)-\d{1,3}(?:-\d{1,3}){3}\b/gi, '$1-[ip]')
      // IPv6 first, it can end with an IPv4 address. Without a digit or a full
      // group it is more likely a namespace, like `ABC::add`.
      .replace(
        /(?<![\w:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?:(?:\.\d{1,3}){3})?(?:%\w{1,20})?(?![\w:])/g,
        (found) => {
          const address = found.split('%')[0];
          const looksLikeOne = /\d/.test(address) || address.split(':').some((group) => group.length === 4);
          return looksLikeOne && isIP(address) === 6 ? '[ip]' : found;
        }
      )
      .replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)/g, (found) => (isIP(found) === 4 ? '[ip]' : found))
  );
}

/**
 * Redact, then cut: cutting first can leave half a secret that no pattern
 * recognizes. Only a bounded part is looked at, a message can be megabytes.
 */
function clean(text: string, max: number): string {
  let slice = text.slice(0, max + LOOKAHEAD);
  if (slice.length < text.length) {
    // The last word is incomplete: it is not shown at all.
    let end = slice.length;
    while (end > 0 && !/\s/.test(slice[end - 1])) end--;
    slice = `${slice.slice(0, end)}...`;
  }
  return truncate(redact(slice), max);
}

/** Text from an error, ready for a code block: it cannot close it. */
function forBlock(text: string, max: number, maxLine = MAX_LINE): string {
  const plain = text
    .slice(0, max + LOOKAHEAD + 1)
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    // Control and direction-changing characters.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
  return (
    clean(plain, max)
      .split('\n')
      .map((line) => truncate(line, maxLine))
      .join('\n')
      // Three backticks would end the block: swap them for a look-alike.
      .replace(/`{3,}/g, (run) => 'ˋ'.repeat(run.length))
  );
}

/** Cut to a length in UTF-16 units without splitting a character. */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const char of text) {
    if (out.length + char.length > max - 3) break;
    out += char;
  }
  return `${out}...`;
}

const block = (text: string) => ['```', text, '```'].join('\n');

function title(input: IssueDraftInput): string {
  const firstLine = (input.message ?? '').trim().split(/\r\n|[\r\n\u2028\u2029]/)[0];
  const raw = firstLine ? `${input.type}: ${firstLine}` : input.type;
  const plain = clean(
    // eslint-disable-next-line no-control-regex
    raw.slice(0, MAX_TITLE + LOOKAHEAD + 1).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' '),
    MAX_TITLE
  )
    // A full-width at sign reads the same and notifies nobody.
    .replaceAll('@', '＠')
    .replaceAll('`', "'")
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(plain, MAX_TITLE) || 'Error';
}

export function buildIssueDraft(input: IssueDraftInput): { title: string; body: string } {
  // Each value is cleaned on its own, so a long one cannot push another away.
  const services = input.services.slice(0, MAX_SERVICES).map((name) => clean(name, 200));
  const details = [
    `Type: ${clean(input.type, MAX_LINE)}`,
    `First seen: ${input.firstSeen.toISOString()}`,
    `Last seen: ${input.lastSeen.toISOString()}`,
    `Occurrences: ${input.occurrences}`,
    `Services: ${truncate(services.join(', '), 1_000) || 'unknown'}`,
  ].join('\n');

  const sections = [
    'Error reported by LogTide.',
    block(forBlock(details, 2_000, 1_100)),
    'Message:',
    block(forBlock(input.message ?? '', MAX_MESSAGE)),
  ];
  if (input.stack.length > 0) {
    // Frame by frame: a huge one must not hide the frames after it.
    const lines = input.stack
      .slice(0, MAX_STACK_LINES)
      .flatMap((entry) => forBlock(entry, MAX_LINE).split('\n'))
      .slice(0, MAX_STACK_LINES);
    sections.push(`Stack trace of the latest event (first ${MAX_STACK_LINES} lines):`, block(lines.join('\n')));
  }
  if (input.url) sections.push(`Open in LogTide: ${input.url}`);

  return { title: title(input), body: sections.join('\n\n') };
}
