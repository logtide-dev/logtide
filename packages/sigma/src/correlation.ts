import type { ParsedSigmaRule, SigmaRule } from './types.js';

/**
 * Correlation rules: several events, of one or more rules, within a time span.
 * https://github.com/SigmaHQ/sigma-specification (correlation rules), and the
 * older "| count() by field > 10" with a timeframe, which becomes the same thing.
 */
export type CorrelationType = 'event_count' | 'value_count' | 'temporal' | 'temporal_ordered';

export interface CorrelationRule {
  id: string;
  title: string;
  name?: string;
  level?: string;
  tags?: string[];
  type: CorrelationType;
  /** Ids of the rules, or other correlations, it is about. */
  rules: string[];
  groupBy: string[];
  timespanMs: number;
  /** Events, different values or different rules needed. */
  atLeast: number;
  /** Of value_count: the fields whose values are counted. */
  countOf: string[];
  /** Name of the field in each rule, by group field and rule name or id. */
  aliases: Record<string, Record<string, string>>;
  /** The rules it is about also count on their own. */
  generate: boolean;
}

export interface CorrelationMatch {
  rule: CorrelationRule;
  /** The values of the group-by fields. */
  group: Record<string, unknown>;
  /** At least this many events, values or rules were in the time span. */
  count: number;
  from: Date;
  to: Date;
}

export interface CorrelationStats {
  /** Events held in memory now. */
  events: number;
  /** Events forgotten too early because of maxEvents: some correlation may have been missed. */
  evicted: number;
  /** Events ignored because they arrived later than maxLateMs allows. */
  late: number;
  /** Events without a time that can be read, or more than a day in the future. */
  untimed: number;
  /** Events without one of the group-by fields. */
  ungrouped: number;
}

export interface CorrelateOptions {
  /** Path of the field with the time of an event, or a function that reads it. */
  time: string | ((event: Record<string, unknown>) => unknown);
  /** How much later than the newest event of its group an event may arrive. One minute by default. */
  maxLateMs?: number;
  /** Events kept in memory, over all rules and groups. 100,000 by default. */
  maxEvents?: number;
}

type Tell = (code: string, message: string) => void;

const TYPES = new Set(['event_count', 'value_count', 'temporal', 'temporal_ordered']);
const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** "5m" in milliseconds. Months and years have no fixed length: null, as for anything else. */
function duration(value: unknown): number | null {
  const found = /^([1-9]\d{0,8})([smhdw])$/.exec(String(value));
  return found ? Number(found[1]) * UNITS[found[2]] : null;
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const names = (value: unknown): string[] | null => {
  const list = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
  return list.every((v) => typeof v === 'string' && v !== '') ? (list as string[]) : null;
};

/** The least count a condition such as { gte: 10 } asks for. */
function atLeast(condition: Record<string, unknown>, tell: Tell): number | null {
  const limits = Object.entries(condition).filter(([key]) => key !== 'field');
  if (limits.length === 0) {
    tell('invalid_rule', 'The correlation condition needs a number, such as "gte: 10"');
    return null;
  }
  if (limits.length > 1 || !['gte', 'gt'].includes(limits[0][0])) {
    tell('correlation', 'Only "gte" or "gt" is supported: anything else is known only once the time span is over');
    return null;
  }
  const [operator, value] = limits[0];
  const least = Number(value) + (operator === 'gt' ? 1 : 0);
  if (typeof value !== 'number' || !Number.isInteger(value) || least < 1) {
    tell('invalid_rule', `The correlation condition needs a whole number of at least 1, not ${JSON.stringify(value)}`);
    return null;
  }
  return least;
}

/** Reads a correlation document. The rules it names are looked up later. */
export function readCorrelation(raw: SigmaRule, id: string, tell: Tell): CorrelationRule | null {
  const wrong = (message: string) => {
    tell('invalid_rule', message);
    return null;
  };
  const c: unknown = raw.correlation;
  if (typeof raw.title !== 'string' || raw.title === '') return wrong('Missing or invalid "title" field');
  if (!isMap(c)) return wrong('"correlation" must have a type, rules and a timespan');
  if (!TYPES.has(String(c.type))) {
    tell('correlation', `The correlation type "${String(c.type)}" is not supported. Use ${[...TYPES].join(', ')}`);
    return null;
  }
  const type = c.type as CorrelationType;
  const rules = names(c.rules);
  if (!rules || rules.length === 0) return wrong('"correlation.rules" must name at least one rule');
  const groupBy = names(c['group-by']);
  if (!groupBy) return wrong('"correlation.group-by" must be a list of fields');
  if (c.timespan === undefined) return wrong('"correlation.timespan" is missing, for example 5m');
  const timespanMs = duration(c.timespan);
  if (timespanMs === null) {
    tell('correlation', `The time span "${String(c.timespan)}" is not supported. Use a number with s, m, h, d or w`);
    return null;
  }
  const aliases = c.aliases ?? {};
  if (!isMap(aliases) || !Object.values(aliases).every((a) => isMap(a) && Object.values(a).every((f) => typeof f === 'string'))) {
    return wrong('"correlation.aliases" must give, for each alias, the field of each rule');
  }

  const temporal = type === 'temporal' || type === 'temporal_ordered';
  let least: number | null = rules.length;
  let countOf: string[] = [];
  if (c.condition !== undefined || !temporal) {
    if (temporal && !isMap(c.condition)) {
      tell('correlation', 'A condition written as an expression is not supported');
      return null;
    }
    if (!isMap(c.condition)) return wrong('"correlation.condition" is missing, for example { gte: 10 }');
    least = atLeast(c.condition, tell);
    if (least === null) return null;
    if (type === 'temporal_ordered' && least !== rules.length) {
      tell('correlation', 'temporal_ordered needs all of its rules: remove the condition');
      return null;
    }
    if (temporal && least > rules.length) return wrong('The correlation asks for more rules than it names');
    if (type === 'value_count') {
      countOf = names(c.condition.field) ?? [];
      if (countOf.length === 0) return wrong('value_count needs "field" in its condition');
    }
  }
  return {
    ...described(raw, id),
    type,
    rules,
    groupBy,
    timespanMs,
    atLeast: least,
    countOf,
    aliases: aliases as CorrelationRule['aliases'],
    generate: c.generate === true,
  };
}

const described = (raw: SigmaRule, id: string) => ({
  id,
  title: raw.title,
  ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
  ...(raw.level ? { level: raw.level } : {}),
  ...(raw.tags ? { tags: raw.tags } : {}),
});

const COUNT = /^(.+?)\|\s*count\(\s*([^()|]*?)\s*\)(?:\s+by\s+([^|<>=]+?))?\s*(>=|>)\s*(\d{1,9})\s*$/i;

/** The id under which the events of an old count() rule are followed. */
export const baseOf = (id: string) => `count() of ${id}`;

/** An old rule with "| count()": the rule for single events, and the correlation over them. Null when it is not one. */
export function splitCount(rule: ParsedSigmaRule): { base: ParsedSigmaRule; correlation: CorrelationRule } | null {
  const { condition, timeframe, ...selections } = rule.detection;
  const found = typeof condition === 'string' ? COUNT.exec(condition) : null;
  const timespanMs = duration(timeframe);
  if (!found || timespanMs === null) return null;
  const [, base, field, by, operator, number] = found;
  const least = Number(number) + (operator === '>' ? 1 : 0);
  if (least < 1) return null;
  return {
    base: { ...rule, detection: { ...selections, condition: base.trim() } },
    correlation: {
      ...described(rule, rule.id),
      type: field === '' ? 'event_count' : 'value_count',
      rules: [baseOf(rule.id)],
      groupBy: by ? by.split(',').map((f) => f.trim()) : [],
      timespanMs,
      atLeast: least,
      countOf: field === '' ? [] : [field],
      aliases: {},
      generate: false,
    },
  };
}

/** Reads a field of what fed a correlation: an event, or the group of another correlation. */
export type Source = (field: string) => unknown;

interface Entry {
  t: number;
  /** Order of arrival. */
  seq: number;
  value?: string;
}

interface Group {
  rule: CorrelationRule;
  values: Record<string, unknown>;
  newest: number;
  lastFired: number;
  /** One list for the counts, one for each rule for the temporal types; by time, then arrival. */
  lists: Entry[][];
}

interface Window {
  count: number;
  from: number;
  to: number;
}

const before = (a: Entry, b: Entry) => a.t < b.t || (a.t === b.t && a.seq < b.seq);

/** Position of the first entry for which `reached` holds, in a list where it holds from some point on. */
function firstWhere(list: Entry[], reached: (e: Entry) => boolean): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (reached(list[middle])) high = middle;
    else low = middle + 1;
  }
  return low;
}

const DAY = 86_400_000;
/** Lists longer than this are thinned out to what can still matter. */
const LONG = 1000;

export class CorrelationState {
  readonly stats: CorrelationStats = { events: 0, evicted: 0, late: 0, untimed: 0, ungrouped: 0 };
  /** Least recently used first. */
  private readonly groups = new Map<string, Group>();
  private seq = 0;
  private readonly maxLate: number;
  private readonly maxEvents: number;

  /** `rules` in an order in which each comes after the correlations it is about. */
  constructor(
    private readonly rules: readonly CorrelationRule[],
    private readonly nameOf: (id: string) => string | undefined,
    options: Pick<CorrelateOptions, 'maxLateMs' | 'maxEvents'>
  ) {
    this.maxLate = options.maxLateMs ?? 60_000;
    this.maxEvents = Math.max(1, options.maxEvents ?? 100_000);
  }

  /** `sources`: the rules that matched this event, by id. */
  add(time: unknown, sources: Map<string, Source>): CorrelationMatch[] {
    const t = readTime(time);
    if (t === null || t > Date.now() + DAY) {
      this.stats.untimed++;
      return [];
    }
    const seq = ++this.seq;
    const matches: CorrelationMatch[] = [];
    for (const rule of this.rules) {
      const temporal = rule.type === 'temporal' || rule.type === 'temporal_ordered';
      const counted = new Set<string>();
      let match: CorrelationMatch | undefined;
      rule.rules.forEach((id, position) => {
        const source = sources.get(id);
        if (!source) return;
        const read = (field: string) => {
          const names = Object.prototype.hasOwnProperty.call(rule.aliases, field) ? rule.aliases[field] : undefined;
          return source(names?.[id] ?? names?.[this.nameOf(id) ?? ''] ?? field);
        };
        const values = rule.groupBy.map(read);
        if (values.some((v) => v === undefined || v === null)) {
          this.stats.ungrouped++;
          return;
        }
        const entry: Entry = { t, seq };
        if (rule.type === 'value_count') {
          const value = rule.countOf.map(read);
          if (value.some((v) => v === undefined || v === null)) return;
          entry.value = JSON.stringify(value);
        }
        const key = JSON.stringify([rule.id, ...values]);
        // An event that several of the rules match is still one event.
        if (!temporal && counted.has(key)) return;
        counted.add(key);
        match = this.put(rule, key, values, temporal ? position : 0, entry) ?? match;
      });
      if (!match) continue;
      matches.push(match);
      const { group } = match;
      sources.set(rule.id, (field) => (Object.prototype.hasOwnProperty.call(group, field) ? group[field] : undefined));
    }
    return matches;
  }

  private put(rule: CorrelationRule, key: string, values: unknown[], at: number, entry: Entry): CorrelationMatch | undefined {
    let group = this.groups.get(key);
    if (group) {
      this.groups.delete(key);
    } else {
      group = {
        rule,
        values: Object.fromEntries(rule.groupBy.map((field, i) => [field, values[i]])),
        newest: -Infinity,
        lastFired: -Infinity,
        lists: Array.from({ length: rule.type.startsWith('temporal') ? rule.rules.length : 1 }, () => []),
      };
    }
    this.groups.set(key, group);
    if (entry.t < group.newest - this.maxLate) {
      this.stats.late++;
      return undefined;
    }
    group.newest = Math.max(group.newest, entry.t);
    const oldest = group.newest - this.maxLate - rule.timespanMs;
    for (const list of group.lists) {
      const passed = firstWhere(list, (e) => e.t >= oldest);
      if (passed > 0) this.drop(list, passed);
    }
    const list = group.lists[at];
    const place = firstWhere(list, (e) => before(entry, e));
    list.splice(place, 0, entry);
    this.stats.events++;

    const found = this.window(group, at, place, entry);
    this.thin(group, list, found !== null);
    this.makeRoom(entry.t);
    if (!found || Math.abs(entry.t - group.lastFired) <= rule.timespanMs) return undefined;
    group.lastFired = entry.t;
    return { rule, group: group.values, count: found.count, from: new Date(found.from), to: new Date(found.to) };
  }

  private drop(list: Entry[], count: number): void {
    list.splice(0, count);
    this.stats.events -= count;
  }

  /** A time span that holds what the rule asks for, with the new entry in it. */
  private window({ rule, lists }: Group, at: number, place: number, entry: Entry): Window | null {
    const { timespanMs: span, atLeast } = rule;
    switch (rule.type) {
      case 'event_count':
        return eventCount(lists[0], place, atLeast, span);
      case 'value_count':
        return valueCount(lists[0], place, atLeast, span);
      case 'temporal':
        return together(lists, entry, atLeast, span);
      case 'temporal_ordered':
        return inOrder(lists, at, entry, span);
    }
  }

  /** Forgets what cannot change an answer any more, in groups with very many events. */
  private thin({ rule }: Group, list: Entry[], holds: boolean): void {
    if (rule.type === 'event_count') {
      if (holds && list.length > 2 * rule.atLeast) this.drop(list, list.length - rule.atLeast);
    } else if (rule.type === 'value_count') {
      if (list.length <= 2 * Math.max(LONG, rule.atLeast)) return;
      const latest = new Map(list.map((e) => [e.value, e]));
      this.stats.events -= list.length - latest.size;
      list.splice(0, list.length, ...[...latest.values()].sort((a, b) => (before(a, b) ? -1 : 1)));
    } else if (rule.type === 'temporal' && list.length > 2 * LONG) {
      this.drop(list, list.length - LONG);
    }
  }

  private makeRoom(now: number): void {
    while (this.stats.events > this.maxEvents) {
      const [key, group] = this.groups.entries().next().value!;
      const needed = now - this.maxLate - group.rule.timespanMs;
      if (this.groups.size > 1) {
        for (const list of group.lists) {
          for (const e of list) if (e.t >= needed) this.stats.evicted++;
          this.stats.events -= list.length;
        }
        this.groups.delete(key);
        continue;
      }
      // One group alone fills the memory: its oldest events go.
      const longest = group.lists.reduce((a, b) => (b.length > a.length ? b : a));
      const count = Math.min(longest.length, Math.max(1, longest.length >> 3));
      for (let i = 0; i < count; i++) if (longest[i].t >= needed) this.stats.evicted++;
      this.drop(longest, count);
    }
    // Groups with nothing in them would pile up too.
    while (this.groups.size > this.maxEvents) this.groups.delete(this.groups.keys().next().value!);
  }
}

function eventCount(list: Entry[], place: number, least: number, span: number): Window | null {
  for (let start = place; start >= 0 && start > place - least; start--) {
    const end = start + least - 1;
    if (end >= list.length || list[end].t - list[start].t > span) continue;
    const first = firstWhere(list, (e) => e.t >= list[end].t - span);
    return { count: end - first + 1, from: list[first].t, to: list[end].t };
  }
  return null;
}

function valueCount(list: Entry[], place: number, least: number, span: number): Window | null {
  const { t } = list[place];
  if (place === list.length - 1) {
    // The newest event, nearly always: look back until there are enough.
    const seen = new Set<string | undefined>();
    for (let i = place; i >= 0 && list[i].t >= t - span; i--) {
      seen.add(list[i].value);
      if (seen.size >= least) return { count: seen.size, from: list[i].t, to: t };
    }
    return null;
  }
  const seen = new Map<string | undefined, number>();
  let end = firstWhere(list, (e) => e.t >= t - span);
  for (let start = end; start <= place; start++) {
    for (; end < list.length && list[end].t <= list[start].t + span; end++) {
      seen.set(list[end].value, (seen.get(list[end].value) ?? 0) + 1);
    }
    if (seen.size >= least) return { count: seen.size, from: list[start].t, to: list[end - 1].t };
    const left = seen.get(list[start].value)! - 1;
    if (left === 0) seen.delete(list[start].value);
    else seen.set(list[start].value, left);
  }
  return null;
}

/** Entries of enough different lists within the time span. */
function together(lists: Entry[][], entry: Entry, least: number, span: number): Window | null {
  const newest = lists.every((list) => list.length === 0 || list[list.length - 1].t <= entry.t);
  const starts = newest
    ? [entry.t - span]
    : lists.flatMap((list) => {
        const from = firstWhere(list, (e) => e.t >= entry.t - span);
        return list.slice(from, firstWhere(list, (e) => e.t > entry.t)).map((e) => e.t);
      });
  for (const start of starts) {
    const found: number[] = [];
    for (const list of lists) {
      const last = firstWhere(list, (e) => e.t > start + span) - 1;
      if (last >= 0 && list[last].t >= start) found.push(list[last].t);
    }
    if (found.length >= least) return { count: found.length, from: Math.min(...found), to: Math.max(...found) };
  }
  return null;
}

/** One entry of each list, in the order of the lists, as close as possible around the new one. */
function inOrder(lists: Entry[][], at: number, entry: Entry, span: number): Window | null {
  let first = entry;
  for (let i = at - 1; i >= 0; i--) {
    const list = lists[i];
    const place = firstWhere(list, (e) => !before(e, first)) - 1;
    if (place < 0) return null;
    first = list[place];
  }
  let last = entry;
  for (let i = at + 1; i < lists.length; i++) {
    const place = firstWhere(lists[i], (e) => before(last, e));
    if (place === lists[i].length) return null;
    last = lists[i][place];
  }
  return last.t - first.t <= span ? { count: lists.length, from: first.t, to: last.t } : null;
}

/** Milliseconds since 1970; numbers are told apart by their size. */
export function readTime(value: unknown): number | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'bigint') return readTime(Number(value));
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^\d+(\.\d+)?$/.test(text)) return readTime(Number(text));
    const parsed = Date.parse(text);
    return text === '' || Number.isNaN(parsed) ? null : parsed;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value < 1e11) return value * 1000;
  if (value < 1e14) return value;
  return value < 1e17 ? value / 1e3 : value / 1e6;
}
