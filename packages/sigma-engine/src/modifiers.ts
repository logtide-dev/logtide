/**
 * The value modifiers of a detection key such as "CommandLine|contains|all",
 * read the same way by the matcher and by the support check.
 * https://github.com/SigmaHQ/sigma-specification (modifiers appendix)
 */

export type Comparator =
  | 'contains'
  | 'startswith'
  | 'endswith'
  | 're'
  | 'cidr'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte';

export type Encoding = 'base64' | 'base64offset' | 'utf16le' | 'utf16' | 'utf16be' | 'wide';

export interface ParsedKey {
  /** Empty for keywords ("|all"). */
  field: string;
  comparator?: Comparator;
  encodings: Encoding[];
  all: boolean;
  cased: boolean;
  windash: boolean;
  exists: boolean;
  /** The rule value is the name of another field, whose value is compared. */
  fieldRef: boolean;
  /** Regex flags from |i, |m and |s. */
  reFlags: string;
  problems: Array<{ code: 'unknown_modifier' | 'unsupported_modifier' | 'modifier_combination'; message: string }>;
}

const COMPARATORS = new Set<string>(['contains', 'startswith', 'endswith', 're', 'cidr', 'gt', 'gte', 'lt', 'lte']);
const ENCODINGS = new Set<string>(['base64', 'base64offset', 'utf16le', 'utf16', 'utf16be', 'wide']);
const NOT_SUPPORTED = new Set<string>([
  'neq',
  'expand',
  'minute',
  'hour',
  'day',
  'week',
  'month',
  'year',
]);

/** What the author of a modifier that does not exist probably wants. */
function suggestion(written: string): string {
  const lower = written.toLowerCase();
  if (COMPARATORS.has(lower) || ENCODINGS.has(lower) || ['all', 'cased', 'windash', 'exists'].includes(lower)) {
    return `Modifiers are lower case: use |${lower}`;
  }
  if (lower === 'equals' || lower === 'eq') return 'Remove it: a field is compared for equality without a modifier';
  return 'Remove it, or use one of |contains, |startswith, |endswith, |re, |cidr, |all or |exists';
}

const REGEX_FLAG_NAMES: Record<string, string> = { ignorecase: 'i', multiline: 'm', dotall: 's' };

const cache = new Map<string, ParsedKey>();

export function parseFieldKey(key: string): ParsedKey {
  let parsed = cache.get(key);
  if (!parsed) {
    parsed = parse(key);
    if (cache.size >= 5000) cache.clear();
    cache.set(key, parsed);
  }
  return parsed;
}

function parse(key: string): ParsedKey {
  const [field, ...modifiers] = key.split('|');
  const result: ParsedKey = {
    field,
    encodings: [],
    all: false,
    cased: false,
    windash: false,
    exists: false,
    fieldRef: false,
    reFlags: '',
    problems: [],
  };
  const combination = (message: string) => result.problems.push({ code: 'modifier_combination', message });

  for (const written of modifiers) {
    // The long names pySigma accepts for the regex flags.
    const m = REGEX_FLAG_NAMES[written] ?? written;
    if (COMPARATORS.has(m)) {
      if (result.comparator) combination(`|${result.comparator} and |${m} cannot be used together`);
      result.comparator = m as Comparator;
    } else if (ENCODINGS.has(m)) {
      if (result.comparator) combination(`|${m} must come before |${result.comparator}`);
      result.encodings.push(m as Encoding);
    } else if (m === 'all') result.all = true;
    else if (m === 'cased') result.cased = true;
    else if (m === 'windash') result.windash = true;
    else if (m === 'exists') result.exists = true;
    else if (m === 'fieldref') result.fieldRef = true;
    else if (m === 'i' || m === 'm' || m === 's') {
      if (result.comparator !== 're') combination(`|${m} is only valid after |re`);
      else if (!result.reFlags.includes(m)) result.reFlags += m;
    } else if (NOT_SUPPORTED.has(m)) {
      result.problems.push({
        code: 'unsupported_modifier',
        message: `The |${m} modifier is not supported yet${m === 'neq' ? '. Put the value in a second selection and add "and not" to the condition' : ''}`,
      });
    } else {
      result.problems.push({
        code: 'unknown_modifier',
        message: `Unknown field modifier |${written}. ${suggestion(written)}`,
      });
    }
  }

  if (result.exists && modifiers.length > 1) combination('|exists cannot be combined with other modifiers');

  if (result.fieldRef) {
    if (field === '') combination('|fieldref needs a field to compare');
    if (result.windash || result.encodings.length > 0 || !['contains', 'startswith', 'endswith'].includes(result.comparator ?? 'contains')) {
      combination('|fieldref can only be combined with |contains, |startswith, |endswith, |cased and |all');
    }
  }

  const base64 = result.encodings.filter((e) => e === 'base64' || e === 'base64offset');
  if (result.encodings.length > 0) {
    if (base64.length !== 1 || result.encodings[result.encodings.length - 1] !== base64[0]) {
      combination('Text encodings must end with exactly one of |base64 or |base64offset');
    }
    if (!['contains', 'startswith', 'endswith'].includes(result.comparator ?? '')) {
      combination('A base64 value needs |contains, |startswith or |endswith; add |contains');
    }
  }
  const numericOrSpecial = result.comparator && ['re', 'cidr', 'gt', 'gte', 'lt', 'lte'].includes(result.comparator);
  if (numericOrSpecial && (result.encodings.length > 0 || result.windash || result.cased)) {
    combination(`|${result.comparator} cannot be combined with encodings, |windash or |cased`);
  }
  return result;
}
