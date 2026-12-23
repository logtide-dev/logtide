/**
 * What the logs of each service carry, learned one service at a time and kept
 * in sigma_service_facts. A service is read only in the minutes it last wrote,
 * so a quiet one costs as little as a busy one; one that cannot be read is
 * left "not known" and tried again later, alone.
 */

import type { ServiceActivity } from '@logtide/reservoir';
import { db } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { storableText } from '../../log-pipeline/field-values.js';
import type { ServiceFacts } from './readiness-state.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** How far back a service, and a field of it, counts as seen. */
export const FACTS_WINDOW_MS = 7 * DAY_MS;
export const MAX_SERVICES = 1000;
/** Newest logs of a service its fields are read from, over its newest minutes. */
export const SAMPLE_LOGS = 200;
export const SAMPLE_MINUTES = 10;
/** Levels of nested metadata a field path can be found at. */
const KEY_DEPTH = 5;
const MAX_KEYS = 1000;
const MAX_VALUES = 20;
/** A service that keeps writing is looked at again after this long. */
const REFRESH_MS = 20 * HOUR_MS;
const RETRY_FIRST_MS = 30 * MINUTE_MS;
/** Background work next to the ingestion: few reads at once. */
const AT_ONCE = 2;

/** 30 minutes, an hour, two, ... up to a day. */
export const retryAfter = (failures: number): number =>
  Math.min(DAY_MS, RETRY_FIRST_MS * 2 ** Math.min(failures - 1, 10));

/** The reads of the logs this needs. */
export type FactLogs = Pick<typeof reservoir, 'getServiceActivity' | 'discoverMetadataKeys' | 'distinct'>;

const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** The fields of one service, from its newest minutes only. */
export async function readService(
  projectId: string | string[],
  { service, minutes }: ServiceActivity,
  options: { logs?: FactLogs; depth?: number; sampleLogs?: number; values?: boolean } = {}
): Promise<ServiceFacts> {
  const { logs = reservoir, depth = KEY_DEPTH, sampleLogs = SAMPLE_LOGS, values = true } = options;
  if (minutes.length === 0) return { service, keys: [], products: [], categories: [] };
  const range = { from: minutes[minutes.length - 1], to: new Date(minutes[0].getTime() + MINUTE_MS - 1) };
  const keys = (
    await logs.discoverMetadataKeys({ projectId, service, ...range, minutes, depth, sampleSize: sampleLogs })
  ).map((k) => k.key);

  // The values are asked for only when the logs have the field at all, a
  // minute at a time: a range over them would hold every log in between.
  const valuesOf = async (field: 'product' | 'category') => {
    const found = new Set<string>();
    if (!values || !keys.includes(field)) return [];
    for (const minute of minutes) {
      const to = new Date(minute.getTime() + MINUTE_MS - 1);
      const page = await logs.distinct({ field: `metadata.${field}`, projectId, service, from: minute, to, limit: MAX_VALUES });
      for (const value of page.values) found.add(value);
      if (found.size >= MAX_VALUES) break;
    }
    return [...found].slice(0, MAX_VALUES);
  };
  return { service, keys, products: await valuesOf('product'), categories: await valuesOf('category') };
}

export interface KnownServices {
  /** Services with facts, also from an earlier look when the last one failed. */
  known: ServiceFacts[];
  /** Services that wrote, or may have written, and were never looked at with success. */
  unknown: string[];
  /** False when a service may exist that is in neither list. */
  complete: boolean;
  /** When there is more to do; null when everything is up to date. */
  resumeAt: Date | null;
}

export interface RefreshOptions {
  organizationId: string;
  projectId: string;
  /** No service is started after this. */
  deadline: number;
  shouldStop?: () => boolean;
  now?: () => Date;
  logs?: FactLogs;
}

interface StoredFacts {
  service: string;
  keys: Record<string, string>;
  products: string[];
  categories: string[];
  last_minute: Date | string | null;
  checked_at: Date | string | null;
  failures: number;
  retry_at: Date | string | null;
}

const time = (value: Date | string | null): number | null => (value === null ? null : new Date(value).getTime());

/** Whether the service has to be looked at now: never seen, or it wrote since and some time went by. */
function isDue(row: StoredFacts | undefined, newest: Date, now: number): boolean {
  if (!row) return true;
  if (row.retry_at !== null) return time(row.retry_at)! <= now;
  if (row.checked_at === null) return true;
  return newest.getTime() > (time(row.last_minute) ?? 0) && now - time(row.checked_at)! > REFRESH_MS;
}

/**
 * Brings the facts of a project up to date, as far as the time allows, and
 * returns what is known then. Every service is stored as soon as it is read.
 * Throws only when the services cannot be listed.
 */
export async function refreshServiceFacts(options: RefreshOptions): Promise<KnownServices> {
  const { organizationId, projectId, deadline, shouldStop = () => false, now = () => new Date(), logs = reservoir } = options;
  const started = now();
  const from = new Date(started.getTime() - FACTS_WINDOW_MS);
  const activity = await logs.getServiceActivity({ projectId, from, to: started, minutes: SAMPLE_MINUTES, limit: MAX_SERVICES });

  const stored = new Map<string, StoredFacts>(
    (
      await db
        .selectFrom('sigma_service_facts')
        .select(['service', 'keys', 'products', 'categories', 'last_minute', 'checked_at', 'failures', 'retry_at'])
        .where('organization_id', '=', organizationId)
        .where('project_id', '=', projectId)
        .execute()
    ).map((r) => [r.service, r as StoredFacts])
  );

  const never = (service: string) => (stored.get(service)?.checked_at ?? null) === null;
  const todo = activity.services
    .filter((s) => isDue(stored.get(s.service), s.minutes[0], started.getTime()))
    // Never seen first, then the ones seen longest ago; the most recently active first among equals.
    .sort((a, b) =>
      Number(never(b.service)) - Number(never(a.service)) ||
      (time(stored.get(a.service)?.checked_at ?? null) ?? 0) - (time(stored.get(b.service)?.checked_at ?? null) ?? 0)
    );

  let next = 0;
  const worker = async () => {
    while (next < todo.length && Date.now() < deadline && !shouldStop()) {
      const service = todo[next++];
      stored.set(service.service, await lookAt(service, stored.get(service.service)));
    }
  };

  const lookAt = async (activeService: ServiceActivity, before: StoredFacts | undefined): Promise<StoredFacts> => {
    const { service } = activeService;
    let row: StoredFacts;
    try {
      const facts = await readService(projectId, activeService, { logs });
      const oldest = dayOf(from);
      const keys = Object.fromEntries(
        [
          ...facts.keys.map((key) => [storableText(key), dayOf(started)] as const),
          // A small sample misses rare fields: the ones of the last days stay.
          ...Object.entries(before?.keys ?? {}).filter(([key, day]) => day >= oldest && !facts.keys.includes(key)),
        ].slice(0, MAX_KEYS)
      );
      row = {
        service,
        keys,
        products: facts.products.length > 0 ? facts.products : (before?.products ?? []),
        categories: facts.categories.length > 0 ? facts.categories : (before?.categories ?? []),
        last_minute: activeService.minutes[0],
        checked_at: now(),
        failures: 0,
        retry_at: null,
      };
    } catch (error) {
      const failures = (before?.failures ?? 0) + 1;
      console.warn('[SigmaReadiness] Service %s of project %s could not be read, tried again later:', service, projectId, error);
      row = {
        service,
        keys: before?.keys ?? {},
        products: before?.products ?? [],
        categories: before?.categories ?? [],
        last_minute: before?.last_minute ?? null,
        checked_at: before?.checked_at ?? null,
        failures,
        retry_at: new Date(now().getTime() + retryAfter(failures)),
      };
    }
    const values = {
      keys: JSON.stringify(row.keys),
      products: row.products.map(storableText),
      categories: row.categories.map(storableText),
      last_minute: row.last_minute,
      checked_at: row.checked_at,
      failures: row.failures,
      retry_at: row.retry_at,
    };
    await db
      .insertInto('sigma_service_facts')
      .values({ project_id: projectId, organization_id: organizationId, service, ...values })
      .onConflict((oc) => oc.columns(['project_id', 'service']).doUpdateSet(values))
      .execute();
    return row;
  };

  await Promise.all(Array.from({ length: AT_ONCE }, worker));

  // Silent for a week: gone. Only when the list is whole, or a service that
  // could not be listed would be forgotten.
  const listed = new Set(activity.services.map((s) => s.service));
  const gone = [...stored.values()].filter(
    (r) => !listed.has(r.service) && (activity.complete || (time(r.last_minute) ?? time(r.retry_at) ?? 0) < from.getTime())
  );
  if (gone.length > 0) {
    await db
      .deleteFrom('sigma_service_facts')
      .where('organization_id', '=', organizationId)
      .where('project_id', '=', projectId)
      .where('service', 'in', gone.map((r) => r.service))
      .execute();
    for (const { service } of gone) stored.delete(service);
  }

  const waits: number[] = [];
  if (next < todo.length) waits.push(now().getTime() + MINUTE_MS);
  // The counts that list the services are still being built.
  if (!activity.complete) waits.push(now().getTime() + 10 * MINUTE_MS);
  for (const row of stored.values()) if (row.retry_at !== null) waits.push(time(row.retry_at)!);
  const seen = [...stored.values()].filter((r) => r.checked_at !== null);
  return {
    known: seen.map((r) => ({ service: r.service, keys: Object.keys(r.keys), products: r.products, categories: r.categories })),
    unknown: [...new Set([...listed, ...stored.keys()])].filter(never),
    complete: activity.complete,
    resumeAt: waits.length > 0 ? new Date(Math.min(...waits)) : null,
  };
}

/** Somebody asked: every service is read again at the next run, also the ones that failed. */
export async function askForFreshFacts(organizationId: string): Promise<void> {
  await db
    .updateTable('sigma_service_facts')
    .set({ retry_at: new Date() })
    .where('organization_id', '=', organizationId)
    .execute();
}

/** Fields already known of the services of some projects, joined by service. */
export async function loadKnownKeys(organizationId: string, projectIds: string[]): Promise<Map<string, string[]>> {
  if (projectIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('sigma_service_facts')
    .select(['service', 'keys'])
    .where('organization_id', '=', organizationId)
    .where('project_id', 'in', projectIds)
    .where('checked_at', 'is not', null)
    .execute();
  const known = new Map<string, Set<string>>();
  for (const row of rows) {
    const keys = known.get(row.service) ?? new Set<string>();
    for (const key of Object.keys(row.keys)) keys.add(key);
    known.set(row.service, keys);
  }
  return new Map([...known].map(([service, keys]) => [service, [...keys]]));
}
