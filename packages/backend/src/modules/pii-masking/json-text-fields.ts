/**
 * Best-effort masking of `"field": value` pairs inside text that is not
 * parseable JSON, typically a JSON body cut at a size limit by the SDK. The
 * JSON path of the masking service would have masked these fields by name;
 * without a parse they are found textually, so a truncated body cannot leak a
 * field the full body would not have.
 *
 * Linear in the text: one pass over the keys, each value skipped by a plain
 * scanner (strings, nested objects/arrays, scalars), an unterminated value
 * running to the end of the text.
 */

export type JsonTextValue =
  /** A string value, decoded (or as written when its escapes do not decode). */
  | { kind: 'string'; text: string }
  /** A number, literal, object or array, as written. */
  | { kind: 'other'; text: string };

/**
 * Returns the JSON text that replaces the value of the field, or null to
 * keep it. `keyLower` is the decoded field name in lower case.
 */
export type JsonTextFieldMasker = (keyLower: string, value: JsonTextValue) => string | null;

// A quoted key followed by a colon. `(?:[^"\\]|\\.)*` cannot backtrack: each
// character is either a plain one or the second of an escape pair.
const KEY_PATTERN = /"((?:[^"\\]|\\.)*)"\s*:\s*/g;

export function maskJsonTextFields(text: string, mask: JsonTextFieldMasker): string {
  const re = new RegExp(KEY_PATTERN.source, 'g');
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = re.lastIndex;
    if (start >= text.length) break;
    const end = valueEnd(text, start);
    const raw = text.slice(start, end);
    const value: JsonTextValue = text[start] === '"'
      ? { kind: 'string', text: decodeBody(raw.slice(1, closesString(text, start) ? -1 : undefined)) }
      : { kind: 'other', text: raw };
    const replacement = mask(decodeBody(m[1]).toLowerCase(), value);
    if (replacement === null) continue; // keep scanning inside the value
    out += text.slice(last, start) + replacement;
    last = end;
    re.lastIndex = end;
  }
  return last === 0 ? text : out + text.slice(last);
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
