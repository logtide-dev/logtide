import { boundedRegexCompiles, boundedRegexGroups } from '../../sigma/regex-guard.js';

const IPV4 = '(?:(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)';
const IPV6 = '(?:[0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|::1|::';

export const BUILTIN_PATTERNS: Record<string, string> = {
  INT:               '[+-]?(?:0|[1-9]\\d*)',
  POSINT:            '[1-9]\\d*|0',
  NUMBER:            '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
  WORD:              '\\w+',
  NOTSPACE:          '\\S+',
  SPACE:             '\\s+',
  DATA:              '[\\s\\S]*?',
  GREEDYDATA:        '[\\s\\S]*',
  IPV4,
  IPV6,
  IP:                `(?:${IPV6}|${IPV4})`,
  HOSTNAME:          '[a-zA-Z0-9][a-zA-Z0-9\\-\\.]*',
  URIPATH:           '/[^\\s?#]*',
  URIPARAM:          '\\?[^\\s#]*',
  URI:               '[a-zA-Z][a-zA-Z0-9+\\-.]*://\\S+',
  QUOTEDSTRING:      '"(?:[^"\\\\]|\\\\.)*"',
  QS:                '"(?:[^"\\\\]|\\\\.)*"',
  STATUS_CODE:       '[1-5]\\d{2}',
  HTTPDATE:          '\\d{2}/\\w+/\\d{4}:\\d{2}:\\d{2}:\\d{2} [+-]\\d{4}',
  TIMESTAMP_ISO8601: '\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?',
  USER:              '[a-zA-Z0-9._-]+',
  METHOD:            '(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|CONNECT|TRACE)',
};

interface FieldMeta {
  name: string;
  type: 'string' | 'int' | 'float';
}

/**
 * Expand a grok-like pattern string into regex source.
 * Syntax: %{PATTERN_NAME:field_name} or %{PATTERN_NAME:field_name:type}
 */
function expandGrok(
  pattern: string,
  customPatterns: Record<string, string> = {}
): { source: string; fields: FieldMeta[] } {
  const all = { ...BUILTIN_PATTERNS, ...customPatterns };
  const fields: FieldMeta[] = [];

  const re = pattern.replace(
    /%\{(\w+)(?::(\w+))?(?::(int|float|string))?\}/g,
    (_, patternName, fieldName, typeName) => {
      const pat = all[patternName];
      if (!pat) throw new Error(`Unknown grok pattern: ${patternName}`);

      if (fieldName) {
        fields.push({ name: fieldName, type: (typeName as FieldMeta['type']) || 'string' });
        return `(?<${fieldName}>${pat})`;
      }
      return `(?:${pat})`;
    }
  );

  return { source: re, fields };
}

const MAX_VALIDATED = 500;
const validated = new Set<string>();

/**
 * Compile a grok-like pattern string into regex source and its fields.
 * Throws for an unknown %{NAME} or a source that is not a valid regular
 * expression. The source is the pipeline author's own regex, so it is only
 * ever compiled and run inside the regex guard worker (see matchGrok).
 */
export function compileGrok(
  pattern: string,
  customPatterns: Record<string, string> = {}
): { source: string; fields: FieldMeta[] } {
  const { source, fields } = expandGrok(pattern, customPatterns);
  if (!validated.has(source)) {
    if (!boundedRegexCompiles(source, '')) {
      throw new Error('Invalid grok pattern: not a valid regular expression');
    }
    if (validated.size >= MAX_VALIDATED) validated.clear();
    validated.add(source);
  }
  return { source, fields };
}

/**
 * Match a grok pattern against input. Returns extracted fields or null.
 */
export function matchGrok(
  pattern: string,
  input: string,
  customPatterns: Record<string, string> = {}
): Record<string, unknown> | null {
  // Text outside %{...} is the pipeline author's own regex, so the match runs
  // in the regex guard: a pattern that backtracks past the time budget is
  // dropped (no extraction) instead of stalling ingestion for everyone.
  // compileGrok first: an unknown %{NAME} or invalid regex still throws here.
  const { source, fields } = compileGrok(pattern, customPatterns);
  if (fields.length === 0) return null;
  const groups = boundedRegexGroups(source, '', input);
  if (!groups) return null;

  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = groups[field.name];
    if (raw === undefined) continue;

    if (field.type === 'int') {
      result[field.name] = parseInt(raw, 10);
    } else if (field.type === 'float') {
      result[field.name] = parseFloat(raw);
    } else {
      result[field.name] = raw;
    }
  }

  return result;
}
