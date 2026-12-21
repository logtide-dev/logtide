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

export interface GrokField {
  name: string;
  type: 'string' | 'int' | 'float';
}

/**
 * Expand a grok-like pattern string into regex source.
 * Syntax: %{PATTERN_NAME:field_name} or %{PATTERN_NAME:field_name:type}
 * Throws for an unknown %{NAME}. Text outside %{...} is the pipeline author's
 * own regex, so the source must only ever be compiled and run by the grok pool.
 */
export function expandGrok(
  pattern: string,
  customPatterns: Record<string, string> = {}
): { source: string; fields: GrokField[] } {
  const all = { ...BUILTIN_PATTERNS, ...customPatterns };
  const fields: GrokField[] = [];

  const re = pattern.replace(
    /%\{(\w+)(?::(\w+))?(?::(int|float|string))?\}/g,
    (_, patternName, fieldName, typeName) => {
      const pat = all[patternName];
      if (!pat) throw new Error(`Unknown grok pattern: ${patternName}`);

      if (fieldName) {
        fields.push({ name: fieldName, type: (typeName as GrokField['type']) || 'string' });
        return `(?<${fieldName}>${pat})`;
      }
      return `(?:${pat})`;
    }
  );

  return { source: re, fields };
}

/** The text of the numbers that is not how String() writes them. */
export function readGrokNumberTexts(
  fields: GrokField[],
  groups: Record<string, string | undefined>
): Record<string, string> {
  const texts: Record<string, string> = {};
  const values = readGrokFields(fields, groups);
  for (const { name, type } of fields) {
    const text = groups[name];
    if (type !== 'string' && text !== undefined && String(values[name]) !== text) texts[name] = text;
  }
  return texts;
}

/** The fields of a match, converted to their types. */
export function readGrokFields(
  fields: GrokField[],
  groups: Record<string, string | undefined>
): Record<string, unknown> {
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
