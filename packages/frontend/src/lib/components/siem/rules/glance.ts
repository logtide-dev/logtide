import { readDefinition, type DefinitionItem } from './rule-definition';

export interface GlanceItem {
  field: string | null;
  /** The comparison, up to the first value: "contains one of:". */
  how: string;
  values: string[];
  /** How many values are left out. */
  more: number;
}

const MOST_ITEMS = 3;
const MOST_VALUES = 3;
/** Shown of a longer list. */
const FEW = 2;

function short(item: DefinitionItem): GlanceItem {
  const many = item.values.length > 1;
  const values = item.values.length > MOST_VALUES ? item.values.slice(0, FEW) : item.values;
  return {
    field: item.field,
    how: many ? `${item.how} ${item.all ? 'all of' : 'one of'}:` : item.how,
    values,
    more: item.values.length - values.length,
  };
}

/** What a rule fires on, short enough for one sentence. Null for one that needs its conditions in full. */
export function glance(detection: unknown): GlanceItem[] | null {
  const { parts, single, timeframe } = readDefinition(detection);
  if (!single || timeframe || parts[0].ways.length !== 1) return null;
  const items = parts[0].ways[0];
  return items.length > 0 && items.length <= MOST_ITEMS ? items.map(short) : null;
}
