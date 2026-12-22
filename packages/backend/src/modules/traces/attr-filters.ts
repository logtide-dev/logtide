import {
  parseLogQuery,
  parseDurationMs,
  isNumericFilterOp,
  parseDecimalNumber,
  metadataFilterSchema,
  LOG_QUERY_LIMITS,
} from '@logtide/shared';
import type { FieldClause, MetadataFilter, NumericComparison } from '@logtide/shared';

/**
 * Where the filters apply. On `trace` and `span` surfaces `duration` takes a
 * unit (a bare number is milliseconds) and, with a comparison operator, is the
 * duration of the trace or span; on `trace`, `spans` with a comparison is the
 * span count. `generic` has no special keys and no units.
 */
export type AttrSurface = 'trace' | 'span' | 'generic';

export type AttrParseResult =
  | {
      ok: true;
      filters: MetadataFilter[];
      durationComparisons?: NumericComparison[];
      spanCountComparisons?: NumericComparison[];
    }
  | { ok: false; error: string; position: number };

/**
 * Parses the `attr` param of the trace list (F3 field-clause syntax) into
 * metadata filters. Only metadata keys are accepted: free text and built-in
 * keys (service:, level:, trace: ...) have their own filters or do not apply
 * to spans.
 */
export function parseAttrFilters(
  attr: string | undefined | null,
  surface: AttrSurface = 'generic'
): AttrParseResult {
  if (attr === undefined || attr === null || attr.trim() === '') {
    return { ok: true, filters: [] };
  }

  const parsed = parseLogQuery(attr, { durationKeys: surface === 'generic' ? [] : ['duration'] });
  // Attributes are flat filters: groups and regex are for log search only.
  const advanced = parsed.tokens.find(
    (t) => t.kind === 'paren' || t.kind === 'regex' || (t.kind === 'field' && /^-?[^:]+:~i?\(/.test(attr.slice(t.start, t.end))),
  );
  if (advanced || (!parsed.ok && parsed.error.message.startsWith('OR between'))) {
    return advanced
      ? { ok: false, error: 'Groups and regex are not supported here, use key:value clauses', position: advanced.start }
      : { ok: false, error: 'OR can only join values of one field, use key:(a OR b)', position: parsed.ok ? 0 : parsed.error.position };
  }
  if (!parsed.ok) {
    // The clause-count error is about the whole input, not one clause.
    const tooMany = parsed.error.message.startsWith('Too many field filters');
    return { ok: false, error: parsed.error.message, position: tooMany ? 0 : parsed.error.position };
  }

  const { query, tokens } = parsed;

  const textToken = tokens.find((t) => t.kind === 'word' || t.kind === 'phrase');
  if (textToken || query.text.all.length > 0 || query.text.anyOf.length > 0 || query.text.none.length > 0) {
    return {
      ok: false,
      error: 'Free text is not supported here, use key:value clauses',
      position: textToken ? textToken.start : 0,
    };
  }

  if (query.fields.length > LOG_QUERY_LIMITS.maxMetadataClauses) {
    return {
      ok: false,
      error: `At most ${LOG_QUERY_LIMITS.maxMetadataClauses} attribute clauses are allowed`,
      position: 0,
    };
  }

  const fieldTokens = tokens.filter((t) => t.kind === 'field');
  const filters: MetadataFilter[] = [];
  const durationComparisons: NumericComparison[] = [];
  const spanCountComparisons: NumericComparison[] = [];

  for (let i = 0; i < query.fields.length; i++) {
    const clause: FieldClause = query.fields[i];
    if (!('metadata' in clause.field)) {
      return {
        ok: false,
        error: 'Use the service and operation filters instead of built-in keys',
        position: fieldTokens[i]?.start ?? 0,
      };
    }
    const key = clause.field.metadata;
    if (surface !== 'generic' && isNumericFilterOp(clause.op)) {
      const text = (clause as { value?: string }).value ?? '';
      if (key === 'duration') {
        durationComparisons.push({ op: clause.op, value: parseDurationMs(text) ?? Number.NaN });
        continue;
      }
      if (key === 'spans') {
        if (surface === 'span') {
          return {
            ok: false,
            error: 'The spans field counts the spans of a trace, it does not apply to spans',
            position: fieldTokens[i]?.start ?? 0,
          };
        }
        spanCountComparisons.push({ op: clause.op, value: parseDecimalNumber(text) ?? Number.NaN });
        continue;
      }
    }
    const raw =
      clause.op === 'in' || clause.op === 'not_in'
        ? { key, op: clause.op, values: clause.values }
        : clause.op === 'exists' || clause.op === 'not_exists'
          ? { key, op: clause.op }
          : { key, op: clause.op, value: (clause as { value?: string }).value };
    const result = metadataFilterSchema.safeParse(raw);
    if (!result.success) {
      return {
        ok: false,
        error: result.error.issues[0]?.message ?? 'Invalid attribute filter',
        position: fieldTokens[i]?.start ?? 0,
      };
    }
    filters.push(result.data);
  }

  return {
    ok: true,
    filters,
    ...(durationComparisons.length > 0 ? { durationComparisons } : {}),
    ...(spanCountComparisons.length > 0 ? { spanCountComparisons } : {}),
  };
}
