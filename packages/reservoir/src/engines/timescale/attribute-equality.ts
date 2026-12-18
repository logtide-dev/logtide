// ============================================================================
// Equality on span attributes the GIN index can answer
// ============================================================================
// `attributes` has a GIN index (jsonb_path_ops, idx_spans_attributes), which
// serves containment only: `attributes @> '{"user.id": "123"}'`. This file
// writes `equals` and `in` so that containment finds the rows and the result
// stays the one of the text comparison (json-path.ts):
//
// - the literal key decides alone whenever it exists, so containment of
//   `{"a.b": value}` is the whole answer for it. A value that reads as a
//   number is looked up as a string and as a number; jsonb finds 1.50 equal
//   to 1.5 where their texts differ, so there the text is compared too;
// - the nested forms of a dotted key (`{"a": {"b": value}}`) only count when
//   no earlier form exists: containment narrows, the full expression decides.
//   `?|` on their first keys comes before, because nearly every span has only
//   flat keys and one look rules out all nested forms.
//
// Without the index (compressed chunks, chunks older than the index) the same
// predicate is a scan, and a cheaper one than the text expression alone.

import { metadataPathCandidates } from '@logtide/shared';

/** Above these the text comparison stays alone: no index lookup is worth it, or a cast could fail. */
const MAX_DOCUMENTS = 200;
const MAX_KEY_DEPTH = 64;
const MAX_NUMBER_LENGTH = 1000;

const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;
/** jsonb has no NUL and no half surrogate pair; a text parameter handles them in its own way. */
const NOT_IN_JSONB = /\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** The JSON texts of every stored value whose scalar text is `value`. */
function jsonForms(value: string): string[] {
  const forms = [JSON.stringify(value)];
  if (value === 'true' || value === 'false' || JSON_NUMBER.test(value)) forms.push(value);
  return forms;
}

/** `{"k1":{"k2":json}}` for the keys k1, k2. */
function nest(keys: string[], json: string): string {
  return keys.reduceRight((inner, key) => `{${JSON.stringify(key)}:${inner}}`, json);
}

/**
 * The predicate "the text of `key` is one of `values`" for the index, or null
 * (with nothing bound) when only the comparison of the resolved text can say
 * it. `bind` adds a parameter and returns its placeholder; `byText` binds and
 * returns that comparison, asked for when a nested form needs it.
 */
export function attributeEqualitySql(
  column: string,
  key: string,
  values: readonly unknown[] | undefined,
  bind: (value: unknown) => string,
  byText: () => string,
): string | null {
  if (!values || values.length === 0 || !values.every((v) => typeof v === 'string')) return null;
  if ([key, ...values].some((s) => NOT_IN_JSONB.test(s))) return null;
  const isNumber = (v: string) => JSON_NUMBER.test(v);
  if (values.some((v) => isNumber(v) && v.length > MAX_NUMBER_LENGTH)) return null;
  const [literal, ...nested] = metadataPathCandidates(key);
  const forms = values.flatMap(jsonForms);
  if (forms.length * (nested.length + 1) > MAX_DOCUMENTS || nested.some((keys) => keys.length > MAX_KEY_DEPTH)) return null;

  const contains = (keySequences: string[][]) =>
    `${column} @> ANY(${bind(keySequences.flatMap((keys) => forms.map((json) => nest(keys, json))))}::jsonb[])`;
  let byLiteral = contains([literal]);
  // `->>` is the scalar text here: the containment already says the value is one.
  if (values.some(isNumber)) byLiteral += ` AND ${column} ->> ${bind(key)}::text = ANY(${bind(values)}::text[])`;
  if (nested.length === 0) return `(${byLiteral})`;
  const firstKeys = bind([...new Set(nested.map((keys) => keys[0]))]);
  return `((${byLiteral}) OR (${column} ?| ${firstKeys}::text[] AND ${contains(nested)} AND ${byText()}))`;
}
