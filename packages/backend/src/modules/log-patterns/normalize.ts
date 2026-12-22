// The variable parts of a message (numbers, addresses, ids, dates) become
// placeholders before grouping. Placeholders are private use characters, so a
// message that literally says "<num>" is not mistaken for one.

export const LINE_CHARS = 1_000;
/** Words past this many are one unsplit tail. */
const MAX_WORDS = 100;

const NAMES = ['date', 'uuid', 'email', 'ip', 'hex', 'id', 'num', '*'] as const;
const FIRST = 0xe000;
export const PLACEHOLDER = /[\uE000-\uE007]/;
export const PLACEHOLDERS = /[\uE000-\uE007]+/g;
const mark = (name: (typeof NAMES)[number]): string => String.fromCharCode(FIRST + NAMES.indexOf(name));
export const ANY = mark('*');

export const renderParts = (word: string): string =>
  word.replace(/[\uE000-\uE007]/g, (c) => `<${NAMES[c.charCodeAt(0) - FIRST]}>`);

// Every alternative is bounded or starts only where a token starts, so a
// hostile line cannot make this slow.
const VARIABLES = new RegExp(
  [
    // uuid
    '(?<uuid>[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})',
    '(?<email>(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){1,8})',
    '(?<date>(?<!\\d)(?:\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:[.,]\\d{1,9})?)?(?:Z|[+-]\\d{2}:?\\d{2})?)?' +
      '|\\d{1,2}/[A-Z][a-z]{2}/\\d{4}(?::\\d{2}:\\d{2}:\\d{2}(?: [+-]\\d{4})?)?' +
      '|\\d{2}:\\d{2}:\\d{2}(?:[.,]\\d{1,9})?)(?!\\d))',
    '(?<ip>(?<![\\d.])(?:\\d{1,3}\\.){3}\\d{1,3}(?![\\d.])' +
      '|(?<![\\w:])(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}(?![\\w:])' +
      '|(?<![\\w:])(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,6})?::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,6})?(?![\\w:]))',
    '(?<hex>0x[0-9a-fA-F]+|(?<![A-Za-z0-9_])(?=[a-fA-F]{0,40}\\d)(?=\\d{0,40}[a-fA-F])[0-9a-fA-F]{8,}(?![A-Za-z0-9_]))',
    // A token of 8 or more mixing letters and digits, like an order number.
    '(?<id>(?<![A-Za-z0-9_-])(?=[A-Za-z_-]{0,40}\\d)(?=[0-9_-]{0,40}[A-Za-z])(?=[A-Za-z_-]{0,40}\\d[A-Za-z_-]{0,40}\\d)[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-]))',
    '(?<num>(?<![A-Za-z_\\d])\\d+(?:\\.\\d+)*)',
  ].join('|'),
  'g',
);

const SEPARATORS = /([\s,;=()[\]{}"'|]+)/;

export interface NormalizedLine {
  /** The text that was read: the first line, at most LINE_CHARS characters. */
  line: string;
  /** True when `line` is the whole message. */
  complete: boolean;
  words: string[];
  /** `seps[i]` comes before `words[i]`; the last one ends the line. */
  seps: string[];
}

export function normalizeMessage(message: string): NormalizedLine {
  const head = message.length > LINE_CHARS ? message.slice(0, LINE_CHARS) : message;
  const newline = head.indexOf('\n');
  let line = newline < 0 ? head : head.slice(0, newline);
  if (line.endsWith('\r')) line = line.slice(0, -1);
  const complete = line.length === message.length && message.length < LINE_CHARS;

  const replaced = line.replace(VARIABLES, (...args) => {
    const groups = args[args.length - 1] as Record<string, string | undefined>;
    for (const name of NAMES) if (name !== '*' && groups[name] !== undefined) return mark(name);
    return args[0] as string;
  });

  // Splitting on a captured pattern alternates words and separators.
  const pieces = replaced.split(SEPARATORS);
  const words: string[] = [];
  const seps: string[] = [];
  let before = '';
  for (let i = 0; i < pieces.length; i++) {
    if (i % 2 === 1) before += pieces[i];
    else if (pieces[i] !== '') {
      if (words.length === MAX_WORDS - 1) {
        seps.push(before);
        words.push(ANY);
        before = '';
        break;
      }
      seps.push(before);
      words.push(pieces[i]);
      before = '';
    }
  }
  seps.push(before);
  return { line, complete, words, seps };
}
