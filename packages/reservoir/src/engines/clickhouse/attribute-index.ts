// ============================================================================
// Skip index for equality on span attributes
// ============================================================================
// A bloom filter per granule over the top-level keys of `attributes` and over
// their values as raw JSON text (`"u-123"`, `500`, `true`). `equals` and `in`
// hand it what a matching span must contain, through indexHint(): the hint
// only skips granules and is never evaluated on rows, so the result stays the
// one of the predicate next to it, with or without the index.
//
// Keys and values share one filter because one predicate can only use one
// index: a dotted key may also live in nested objects, whose inner values are
// not indexed, so the first keys of its nested forms are asked for as well
// and keep every granule that could hold one.
//
// The expression has no lambda: the index analysis of ClickHouse 24.1 does not
// recognize an index whose expression contains one. It must read the same in
// the index and in the hint.

import { metadataPathCandidates } from '@logtide/shared';

const KEYS_AND_VALUES = 'JSONExtractKeysAndValuesRaw(attributes)';
const TOKENS_SQL = `arrayConcat(tupleElement(${KEYS_AND_VALUES}, 1), tupleElement(${KEYS_AND_VALUES}, 2))`;

/** Index declaration for the CREATE TABLE and ADD INDEX statements of spans. */
export const ATTRIBUTES_INDEX_SQL = `idx_spans_attributes ${TOKENS_SQL} TYPE bloom_filter(0.01) GRANULARITY 1`;

/** Values that may be stored as a JSON number or boolean, whose raw text is the value itself. */
const UNQUOTED = /^(true|false|-?\d[\d.eE+-]*)$/;
/** Half a surrogate pair: JSON text that ClickHouse does not parse. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * The hint for "`key` of `attributes` is one of `values`", or null when the
 * index cannot help. Binds `<name>d` (the values as a JSON document, so that
 * ClickHouse writes their raw text the way the index did) and `<name>t`.
 */
export function attributeIndexHint(
  key: string,
  values: readonly string[],
  name: string,
  queryParams: Record<string, unknown>,
): string | null {
  if (values.length === 0 || values.some((v) => ILL_FORMED.test(v))) return null;
  const [, ...nested] = metadataPathCandidates(key);
  queryParams[`${name}d`] = JSON.stringify(Object.fromEntries(values.map((v, i) => [`v${i}`, v])));
  queryParams[`${name}t`] = [...new Set([...values.filter((v) => UNQUOTED.test(v)), ...nested.map((keys) => keys[0])])];
  return `indexHint(hasAny(${TOKENS_SQL}, arrayConcat(tupleElement(JSONExtractKeysAndValuesRaw({${name}d:String}), 2), {${name}t:Array(String)})))`;
}
