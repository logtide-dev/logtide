/** Ready made and saved views of the rules list, and the columns someone chose. */
import { EMPTY_RULE_FILTERS, type RuleFilterValue } from './rule-filters';

export interface RuleView {
  name: string;
  filters: RuleFilterValue;
}

export const READY_VIEWS: Array<RuleView & { hint: string }> = [
  { name: 'All rules', hint: 'Every rule', filters: EMPTY_RULE_FILTERS },
  {
    name: 'Needs attention',
    hint: 'In production or test, but your logs cannot make them match',
    filters: { ...EMPTY_RULE_FILTERS, state: ['production', 'test'], readiness: ['missing_fields', 'no_logs'] },
  },
  {
    name: 'Never fired',
    hint: 'In production or test, and never found anything',
    filters: { ...EMPTY_RULE_FILTERS, state: ['production', 'test'], neverFired: true },
  },
  {
    name: 'In test',
    hint: 'They record what they find and alert nobody',
    filters: { ...EMPTY_RULE_FILTERS, state: ['test'] },
  },
];

export const MAX_SAVED_VIEWS = 20;

/**
 * Columns that can be left out. Name, status and actions always show; source
 * and tactic are the line under the name.
 */
export const OPTIONAL_COLUMNS = [
  { key: 'level', label: 'Severity' },
  { key: 'mitre', label: 'Tactic' },
  { key: 'source', label: 'Source' },
  { key: 'tags', label: 'Labels' },
  { key: 'hits7d', label: 'Hits (7d)' },
  { key: 'lastFiredAt', label: 'Last fired' },
] as const;

export const DEFAULT_HIDDEN_COLUMNS: string[] = ['tags'];

const VIEWS_KEY = 'logtide:rule-views:';
const COLUMNS_KEY = 'logtide:rule-columns';

/** The same choice, whatever the order it was made in. */
export function sameFilters(a: RuleFilterValue, b: RuleFilterValue): boolean {
  const shape = (f: RuleFilterValue) =>
    JSON.stringify(
      Object.entries(f)
        .sort(([x], [y]) => x.localeCompare(y))
        .map(([key, value]) => [key, Array.isArray(value) ? [...value].sort() : value]),
    );
  return shape(a) === shape(b);
}

function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

/** False when the browser keeps nothing (private windows, blocked storage). */
function write(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Views are kept in this browser, apart for each organization. */
export function savedViews(organizationId: string): RuleView[] {
  const stored = read(VIEWS_KEY + organizationId);
  if (!Array.isArray(stored)) return [];
  return stored
    .filter((v) => typeof v?.name === 'string' && typeof v?.filters === 'object' && v.filters)
    .map((v) => ({ name: v.name, filters: { ...EMPTY_RULE_FILTERS, ...v.filters } }))
    .slice(0, MAX_SAVED_VIEWS);
}

export function storeViews(organizationId: string, views: RuleView[]): boolean {
  return write(VIEWS_KEY + organizationId, views);
}

export function hiddenColumns(): string[] {
  const stored = read(COLUMNS_KEY);
  return Array.isArray(stored) ? stored.filter((k) => typeof k === 'string') : DEFAULT_HIDDEN_COLUMNS;
}

export function storeHiddenColumns(hidden: string[]): void {
  write(COLUMNS_KEY, hidden);
}
