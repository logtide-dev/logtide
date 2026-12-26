/**
 * What the confirmed mappings and aliases say about the logs of one service,
 * and the logsource comparison that uses it. Pure, no database.
 *
 * A mapping adds and never removes: the engine first evaluates a rule exactly
 * as it does without any mapping, and only then with these.
 */

import { SigmaFieldMatcher } from '@logtide/sigma-engine/internals';
import { builtInAliases, sourceFamilies, type LogsourceTarget } from './aliases.js';

export type { LogsourceTarget } from './aliases.js';

export interface LogsourceContext {
  mappings: LogsourceTarget[];
  aliases: Map<string, string[]>;
  wrappers: string[];
}

export interface ServiceContext {
  /** Every confirmed mapping and alias. */
  full: LogsourceContext;
  /**
   * The ones out of their quiet period; null when there is none. What only
   * `full` finds is recorded but opens nothing and notifies nobody.
   */
  mature: LogsourceContext | null;
}

export interface MappingRow {
  servicePattern: string;
  product: string | null;
  category: string | null;
  service: string | null;
  quietUntil: Date | null;
}

export interface AliasRow {
  field: string;
  aliases: string[];
  /** Names added recently: they count, quietly, until `quietUntil`. */
  quietAliases: string[];
  quietUntil: Date | null;
  servicePattern: string | null;
  projectScoped: boolean;
  /**
   * Deleted by hand: the row says nothing any more, but until `quietUntil` the
   * names that came back with it gone (the ones not in `aliases`) are quiet.
   */
  removed?: boolean;
}

export type LogsourceResolver = (service: string) => ServiceContext | undefined;

/** A pattern with `*` against a name, without caring about capitals. */
export function patternMatcher(pattern: string): (value: string) => boolean {
  const lower = pattern.toLowerCase();
  if (!lower.includes('*')) return (value) => value.toLowerCase() === lower;
  const parts = lower.split('*');
  return (value) => {
    const text = value.toLowerCase();
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
    let from = first.length;
    for (const part of parts.slice(1, -1)) {
      const at = text.indexOf(part, from);
      if (at === -1 || at + part.length > text.length - last.length) return false;
      from = at + part.length;
    }
    return true;
  };
}

export function createResolver(mappings: MappingRow[], aliases: AliasRow[], now: Date = new Date()): LogsourceResolver {
  const rows = mappings.map((m) => ({
    matches: patternMatcher(m.servicePattern),
    quiet: !!m.quietUntil && m.quietUntil.getTime() > now.getTime(),
    target: {
      ...(m.product ? { product: m.product } : {}),
      ...(m.category ? { category: m.category } : {}),
      ...(m.service ? { service: m.service } : {}),
    } as LogsourceTarget,
  }));
  const allAliases = aliases.map((a) => ({
    ...a,
    matches: a.servicePattern === null ? () => true : patternMatcher(a.servicePattern),
    specificity: (a.projectScoped ? 2 : 0) + (a.servicePattern === null ? 0 : 1),
    quiet: !!a.quietUntil && a.quietUntil.getTime() > now.getTime(),
  }));
  const aliasRows = allAliases.filter((a) => !a.removed);
  const removedRows = allAliases.filter((a) => a.removed && a.quiet);
  const cache = new Map<string, ServiceContext | undefined>();

  const build = (service: string, matching: typeof rows, matureOnly: boolean): LogsourceContext => {
    const targets = matching.map((r) => r.target);
    const builtIn = builtInAliases(sourceFamilies(targets));
    const best = new Map<string, { specificity: number; names: string[] }>();
    for (const row of aliasRows) {
      if (!row.matches(service)) continue;
      const names = matureOnly && row.quiet ? row.aliases.filter((a) => !row.quietAliases.includes(a)) : row.aliases;
      const current = best.get(row.field);
      if (!current || row.specificity > current.specificity) best.set(row.field, { specificity: row.specificity, names });
      else if (row.specificity === current.specificity) current.names = [...new Set([...current.names, ...names])];
    }
    for (const [field, { names }] of best) builtIn.aliases.set(field, names);
    if (matureOnly) {
      for (const row of removedRows) {
        // A more specific row decided before, and still does.
        if (!row.matches(service) || row.specificity < (best.get(row.field)?.specificity ?? 0)) continue;
        const names = builtIn.aliases.get(row.field);
        if (names) builtIn.aliases.set(row.field, names.filter((n) => row.aliases.includes(n)));
      }
    }
    return { mappings: targets, aliases: builtIn.aliases, wrappers: builtIn.wrappers };
  };

  return (service) => {
    if (cache.has(service)) return cache.get(service);
    const matching = rows.filter((r) => r.matches(service));
    let context: ServiceContext | undefined;
    if (matching.length > 0) {
      const full = build(service, matching, false);
      const mature = matching.filter((r) => !r.quiet);
      const pending = mature.length < matching.length || [...aliasRows, ...removedRows].some((a) => a.quiet && a.matches(service));
      context = {
        full,
        mature: !pending ? full : mature.length > 0 ? build(service, mature, true) : null,
      };
    }
    cache.set(service, context);
    return context;
  };
}

/** One log of a mapped service, with its field views built once. */
export interface MappedLog {
  context: ServiceContext;
  views: Map<LogsourceContext, Record<string, any>>;
}

export function mappedLog(resolver: LogsourceResolver, log: { service?: string }): MappedLog | undefined {
  const context = log.service ? resolver(log.service) : undefined;
  return context && { context, views: new Map() };
}

/** The flattened log with the aliased names filled in. Exact names win. */
export function viewOf(context: LogsourceContext, flat: Record<string, any>): Record<string, any> {
  const view: Record<string, any> = { ...flat };
  for (const path of context.wrappers) {
    const inner = SigmaFieldMatcher.getNestedField(flat, path);
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) continue;
    for (const [key, value] of Object.entries(inner)) {
      if (!Object.prototype.hasOwnProperty.call(view, key)) view[key] = value;
    }
  }
  for (const [field, names] of context.aliases) {
    if (SigmaFieldMatcher.getNestedField(view, field) !== undefined) continue;
    const value = firstValue(view, names);
    if (value !== undefined) view[field] = value;
  }
  return view;
}

/**
 * The value of the first name the log has. Of several "path?query" on the same
 * path the one whose query is there goes before the path alone.
 */
function firstValue(view: Record<string, any>, names: string[]): unknown {
  for (const name of names) {
    const value = aliasValue(view, name);
    if (value === undefined) continue;
    const path = name.split('?')[0];
    if (path === name) return value;
    const bare = aliasValue(view, path);
    const whole = names
      .filter((other) => other.startsWith(`${path}?`))
      .map((other) => aliasValue(view, other))
      .find((joined) => joined !== undefined && joined !== bare);
    return whole ?? value;
  }
  return undefined;
}

function aliasValue(view: Record<string, any>, name: string): unknown {
  const split = name.indexOf('?');
  if (split === -1) return SigmaFieldMatcher.getNestedField(view, name);
  const path = SigmaFieldMatcher.getNestedField(view, name.slice(0, split));
  if (typeof path !== 'string') return undefined;
  const query = SigmaFieldMatcher.getNestedField(view, name.slice(split + 1));
  return typeof query === 'string' && query !== '' ? `${path}?${query}` : path;
}

/**
 * Sysmon reports many kinds of events. A category mapped for it stands only
 * for the events of that kind, when the log says which one it is.
 */
const SYSMON_EVENT_IDS: Record<string, number[]> = {
  process_creation: [1],
  network_connection: [3],
  process_termination: [5],
  driver_load: [6],
  image_load: [7],
  create_remote_thread: [8],
  raw_access_thread: [9],
  process_access: [10],
  file_event: [11],
  registry_event: [12, 13, 14],
  dns_query: [22],
  file_delete: [23, 26],
};

function targetsFor(targets: LogsourceTarget[], metadata: Record<string, any>): LogsourceTarget[] {
  if (!targets.some((t) => t.service === 'sysmon')) return targets;
  let id: unknown;
  for (const name of ['EventID', 'event_id', 'winlog.event_id', 'event.code']) {
    id ??= SigmaFieldMatcher.getNestedField(metadata, name);
  }
  if (id === undefined || id === null) return targets;
  return targets.filter((t) => {
    const ids = t.category ? SYSMON_EVENT_IDS[t.category] : undefined;
    return !ids || ids.includes(Number(id));
  });
}

export interface LogsourceLog {
  service?: string;
  metadata?: Record<string, any>;
  [key: string]: any;
}

const matchers = new Map<string, (value: string) => boolean>();

/** `pattern` and `value` in lower case. Run for every rule on every log: no allocation. */
function fits(pattern: string, value: string): boolean {
  if (!pattern.includes('*')) return pattern === value;
  let matches = matchers.get(pattern);
  if (!matches) {
    matches = patternMatcher(pattern);
    if (matchers.size >= 5000) matchers.clear();
    matchers.set(pattern, matches);
  }
  return matches(value);
}

function holds(
  part: 'service' | 'product' | 'category',
  wanted: string,
  own: unknown,
  targets: LogsourceTarget[]
): boolean {
  const value = String(own || '').toLowerCase();
  // A log that says "unknown" is checked against every rule.
  if (value === 'unknown' || fits(wanted, value)) return true;
  for (const target of targets) {
    const stated = target[part];
    if (stated !== undefined && fits(wanted, stated.toLowerCase())) return true;
  }
  return false;
}

/**
 * Whether a rule's logsource applies to a log. Each of service, product and
 * category holds when the log itself says so, as it always did, or when a
 * mapping of its service does.
 */
export function matchesLogsource(
  logsource: Record<string, any> | undefined,
  log: LogsourceLog,
  mappings: LogsourceTarget[] = []
): boolean {
  if (!logsource) return true;
  const { service, product, category } = logsource;
  if (!service && !product && !category) return true;
  const targets = mappings.length > 0 ? targetsFor(mappings, log.metadata ?? {}) : mappings;

  if (service && !holds('service', String(service).toLowerCase(), log.service, targets)) return false;
  if (product) {
    const wanted = String(product).toLowerCase();
    if (wanted !== 'any' && !holds('product', wanted, log.metadata?.product || log.product, targets)) return false;
  }
  if (
    category &&
    !holds('category', String(category).toLowerCase(), log.metadata?.category || log.category || log.service, targets)
  ) {
    return false;
  }
  return true;
}
