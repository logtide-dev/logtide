/**
 * Best-effort masking of `"field": value` pairs inside text that is not
 * parseable JSON, typically a JSON body cut at a size limit by the SDK. The
 * JSON path of the masking service would have masked these fields by name;
 * without a parse they are found textually, so a truncated body cannot leak a
 * field the full body would not have.
 *
 * Linear in the text: the names are found in one pass, and only the value of a
 * field that has a rule is looked at, an unterminated one running to the end of
 * the text.
 */

export type JsonTextValue =
  /** A string value, decoded (or as written when its escapes do not decode). */
  | { kind: 'string'; text: string }
  /** A number, literal, object or array, as written. */
  | { kind: 'other'; text: string };

/** The JSON text that replaces a value, or null to keep it. */
export type JsonTextValueMasker = (value: JsonTextValue) => string | null;

/** What to do with a field, by its decoded name in lower case. Null when no rule is about it. */
export type JsonTextFieldRules = (keyLower: string) => JsonTextValueMasker | null;

export function maskJsonTextFields(text: string, maskerOf: JsonTextFieldRules): string {
  const nextKey = keyFinder(text);
  let out = '';
  let last = 0;
  let from = 0;
  let key: FoundKey | null;
  while ((key = nextKey(from)) !== null) {
    const start = key.valueStart;
    if (start >= text.length) break;
    from = start;
    const mask = maskerOf(decodeBody(key.body).toLowerCase());
    if (!mask) continue; // keep looking inside the value
    const end = valueEnd(text, start);
    const raw = text.slice(start, end);
    const value: JsonTextValue = text[start] === '"'
      ? { kind: 'string', text: decodeBody(raw.slice(1, closesString(text, start) ? -1 : undefined)) }
      : { kind: 'other', text: raw };
    const replacement = mask(value);
    if (replacement === null) continue;
    out += text.slice(last, start) + replacement;
    last = end;
    from = end;
  }
  return last === 0 ? text : out + text.slice(last);
}

interface FoundKey {
  /** The name between its quotes, as written. */
  body: string;
  valueStart: number;
}

const COLON = /\s*:\s*/y;

/**
 * Finds the first quoted name followed by a colon from a position on, the same
 * one as `"((?:[^"\\]|\\.)*)"\s*:\s*` would. Any quote can open a name, an
 * escaped one too when the text was cut or is not JSON.
 */
function keyFinder(text: string): (from: number) => FoundKey | null {
  let closing: Int32Array | null = null;
  // Closing quotes without a colon after them.
  const noColon = new Set<number>();
  return (from) => {
    for (let open = text.indexOf('"', from); open !== -1; open = text.indexOf('"', open + 1)) {
      closing ??= closingQuotes(text);
      const close = closing[open + 1];
      if (close === -1 || noColon.has(close)) continue;
      COLON.lastIndex = close + 1;
      if (COLON.test(text)) return { body: text.slice(open + 1, close), valueStart: COLON.lastIndex };
      noColon.add(close);
    }
    return null;
  };
}

/** For each position, the quote that ends a string whose content goes on from there; -1 when none does. */
function closingQuotes(text: string): Int32Array {
  const closing = new Int32Array(text.length + 2).fill(-1);
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text[i];
    if (c === '"') closing[i] = i;
    else if (c !== '\\') closing[i] = closing[i + 1];
    else if (i + 1 < text.length && !isLineEnd(text[i + 1])) closing[i] = closing[i + 2];
  }
  return closing;
}

function isLineEnd(c: string): boolean {
  return c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029';
}

/** Index just past the value that starts at `i` (the end of the text when it is cut). */
function valueEnd(text: string, i: number): number {
  const first = text[i];
  if (first === '"') return stringEnd(text, i);
  if (first === '{' || first === '[') {
    let depth = 0;
    let j = i;
    while (j < text.length) {
      const c = text[j];
      if (c === '"') {
        j = stringEnd(text, j);
        continue;
      }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return j + 1;
      }
      j++;
    }
    return text.length;
  }
  let j = i;
  while (j < text.length && !',}]\r\n\t '.includes(text[j])) j++;
  return j;
}

/** Index just past the closing quote of the string that opens at `i`. */
function stringEnd(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === '\\') j += 2;
    else if (c === '"') return j + 1;
    else j++;
  }
  return text.length;
}

/** Whether the string that opens at `i` has its closing quote (a cut one does not). */
function closesString(text: string, i: number): boolean {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === '\\') j += 2;
    else if (c === '"') return true;
    else j++;
  }
  return false;
}

/** The content of a JSON string between its quotes, escapes decoded when they can be. */
function decodeBody(body: string): string {
  try {
    return JSON.parse(`"${body}"`) as string;
  } catch {
    return body;
  }
}

// A `name=value` pair of a form-encoded body or query string: the name after
// the start, `&`, `?`, `;` or white space, the value up to the next of them.
const FORM_PAIR_PATTERN = /(^|[&?;\s])([^=&?;\s]{1,256})=([^&;\s]*)/g;

/**
 * The same pass for `name=value` pairs (form-encoded bodies, query strings):
 * `mask` gets the decoded name in lower case and the value as written, and
 * returns the text that replaces the value, or null to keep it.
 */
export function maskFormTextFields(text: string, mask: (keyLower: string, value: string) => string | null): string {
  return text.replace(new RegExp(FORM_PAIR_PATTERN.source, 'g'), (whole, lead: string, name: string, value: string) => {
    let key = name;
    try {
      key = decodeURIComponent(name.replace(/\+/g, ' '));
    } catch {
      // keep the name as written
    }
    const replacement = mask(key.toLowerCase(), value);
    return replacement === null ? whole : `${lead}${name}=${replacement}`;
  });
}
