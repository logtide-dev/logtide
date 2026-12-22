export interface DefinitionItem {
  /** Null: anywhere in the text of the log. */
  field: string | null;
  /** The comparison in words. */
  how: string;
  values: string[];
  /** Every value has to be there, not just one. */
  all: boolean;
}

export interface DefinitionPart {
  name: string;
  /** One of them is enough; all the items of one have to be true. */
  ways: DefinitionItem[][];
}

export interface Definition {
  parts: DefinitionPart[];
  condition: string;
  /** The condition is the one part there is: it needs no explaining. */
  single: boolean;
  timeframe: string | null;
}

const HOW: Record<string, string> = {
  contains: 'contains',
  startswith: 'starts with',
  endswith: 'ends with',
  re: 'matches the pattern',
  cidr: 'is in the network',
  lt: 'is below',
  lte: 'is at most',
  gt: 'is above',
  gte: 'is at least',
};

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v));

function itemOf(key: string, value: unknown): DefinitionItem {
  const [name, ...modifiers] = key.split('|');
  const field = name || null;
  if (modifiers.includes('exists')) {
    const there = value !== false && value !== 'false' && value !== 'no';
    return { field, how: there ? 'is there' : 'is missing', values: [], all: false };
  }
  if (value === null || value === '') return { field, how: 'is empty', values: [], all: false };
  const known = modifiers.find((m) => m in HOW);
  const others = modifiers.filter((m) => m !== known && m !== 'all');
  const how = known ? HOW[known] : field ? 'is' : 'contains';
  return {
    field,
    how: others.length > 0 ? `${how} (${others.join(', ')})` : how,
    values: (Array.isArray(value) ? value : [value]).map((v) => (v === null || v === '' ? 'nothing' : text(v))),
    all: modifiers.includes('all'),
  };
}

function waysOf(selection: unknown): DefinitionItem[][] {
  if (isMap(selection)) return [Object.entries(selection).map(([k, v]) => itemOf(k, v))];
  const list = Array.isArray(selection) ? selection : [selection];
  const maps = list.filter(isMap);
  const words = list.filter((v) => !isMap(v));
  return [...(words.length > 0 ? [[itemOf('', words)]] : []), ...maps.flatMap(waysOf)];
}

/** The `detection` of a Sigma rule, for people who do not read Sigma. Nothing it does not know is left out. */
export function readDefinition(detection: unknown): Definition {
  const source = isMap(detection) ? detection : {};
  const { condition, timeframe, ...selections } = source;
  const conditions = (Array.isArray(condition) ? condition : [condition]).filter((c): c is string => typeof c === 'string');
  const parts = Object.entries(selections).map(([name, selection]) => ({ name, ways: waysOf(selection) }));
  const joined = conditions.join(' or ');
  return {
    parts,
    condition: joined,
    single: parts.length === 1 && joined.trim() === parts[0].name,
    timeframe: timeframe === undefined || timeframe === null ? null : text(timeframe),
  };
}
