/**
 * What the confirmed mappings and aliases say about the logs of one service,
 * and the logsource comparison that uses it. Pure, no database.
 *
 * A mapping adds and never removes: the engine first evaluates a rule exactly
 * as it does without any mapping, and only then with these.
 */

import { SigmaFieldMatcher } from '../field-matcher.js';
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
  const aliasRows = aliases.map((a) => ({
    ...a,
    matches: a.servicePattern === null ? () => true : patternMatcher(a.servicePattern),
    specificity: (a.projectScoped ? 2 : 0) + (a.servicePattern === null ? 0 : 1),
    quiet: !!a.quietUntil && a.quietUntil.getTime() > now.getTime(),
  }));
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
    return { mappings: targets, aliases: builtIn.aliases, wrappers: builtIn.wrappers };
  };

  return (service) => {
    if (cache.has(service)) return cache.get(service);
    const matching = rows.filter((r) => r.matches(service));
    let context: ServiceContext | undefined;
    if (matching.length > 0) {
      const full = build(service, matching, false);
      const mature = matching.filter((r) => !r.quiet);
      const pending = mature.length < matching.length || aliasRows.some((a) => a.quiet && a.matches(service));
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
    for (const name of names) {
      const value = aliasValue(view, name);
      if (value !== undefined) {
        view[field] = value;
        break;
      }
    }
  }
  return view;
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
  if (!logsource || Object.keys(logsource).length === 0) return true;
  const targets = mappings.length > 0 ? targetsFor(mappings, log.metadata ?? {}) : mappings;

  const holds = (part: 'service' | 'product' | 'category', own: unknown): boolean => {
    const pattern = String(logsource[part]).toLowerCase();
    const value = String(own || '').toLowerCase();
    // A log that says "unknown" is checked against every rule.
    if (value === 'unknown') return true;
    const matches = patternMatcher(pattern);
    return matches(value) || targets.some((t) => t[part] !== undefined && matches(t[part]!));
  };

  if (logsource.service && !holds('service', log.service)) return false;
  if (logsource.product && String(logsource.product).toLowerCase() !== 'any') {
    if (!holds('product', log.metadata?.product || log.product)) return false;
  }
  if (logsource.category && !holds('category', log.metadata?.category || log.category || log.service)) return false;
  return true;
}
