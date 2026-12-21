/**
 * Title and body proposed for the issue of an error group. The person sees and
 * edits both before anything is sent.
 *
 * The body carries no log metadata. Everything that comes from the error sits
 * in fenced code blocks, where no tracker reads mentions or markup; addresses,
 * emails, home folder names and credentials in URLs are taken out.
 */
import { isIP } from 'node:net';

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

export function redact(text: string): string {
  return (
    text
      .replace(/(:\/\/)[^/\s"'<>]+@/g, '$1[redacted]@')
      .replace(/[^\s<>()[\]{}"'`,;:=/\\|]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
      .replace(/((?:\/home\/|\/Users\/|[A-Za-z]:\\+Users\\+))[^/\\\s:"']+/g, '$1[user]')
      // IPv6 first, it can end with an IPv4 address.
      .replace(
        /(?<![\w:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?:(?:\.\d{1,3}){3})?(?:%\w+)?(?![\w:])/g,
        (found) => (/\d/.test(found) && isIP(found.split('%')[0]) === 6 ? '[ip]' : found)
      )
      .replace(/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)/g, (found) => (isIP(found) === 4 ? '[ip]' : found))
  );
}

/** Text from an error, ready for a code block: it cannot close it. */
function forBlock(text: string): string {
  const lines = text
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    // Control and direction-changing characters.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .split('\n')
    .map((line) => truncate(line, MAX_LINE))
    .join('\n');
  // Three backticks would end the block: swap them for a look-alike.
  return redact(lines).replace(/`{3,}/g, (run) => 'ˋ'.repeat(run.length));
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
  // Cut before any pattern runs: an error message can be megabytes long.
  const raw = truncate(firstLine ? `${input.type}: ${firstLine}` : input.type, MAX_LINE);
  const plain = redact(
    // eslint-disable-next-line no-control-regex
    raw.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ')
  )
    // A full-width at sign reads the same and notifies nobody.
    .replaceAll('@', '＠')
    .replaceAll('`', "'")
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(plain, MAX_TITLE) || 'Error';
}

export function buildIssueDraft(input: IssueDraftInput): { title: string; body: string } {
  const details = [
    `Type: ${input.type}`,
    `First seen: ${input.firstSeen.toISOString()}`,
    `Last seen: ${input.lastSeen.toISOString()}`,
    `Occurrences: ${input.occurrences}`,
    `Services: ${truncate(input.services.slice(0, MAX_SERVICES).join(', '), 1_000) || 'unknown'}`,
  ].join('\n');

  const sections = [
    'Error reported by LogTide.',
    block(forBlock(details)),
    'Message:',
    block(forBlock(truncate(input.message ?? '', MAX_MESSAGE))),
  ];
  if (input.stack.length > 0) {
    const stack = input.stack.slice(0, MAX_STACK_LINES).join('\n').split(/\r\n|[\r\n]/).slice(0, MAX_STACK_LINES);
    sections.push(`Stack trace of the latest event (first ${MAX_STACK_LINES} lines):`, block(forBlock(stack.join('\n'))));
  }
  if (input.url) sections.push(`Open in LogTide: ${input.url}`);

  return { title: title(input), body: sections.join('\n\n') };
}
