/**
 * When ingestion was able to take logs. A window without this sign is unknown,
 * not empty: LogTide being down must not read as every service falling silent.
 * Kept in system_settings as ranges of time, written by the backends.
 */
import { sql } from 'kysely';
import { db } from '../../../../database/connection.js';
import { reservoir } from '../../../../database/reservoir.js';
import { WINDOW_MS } from '../../../anomaly/types.js';
import { HISTORY_DAYS } from './history.js';

export const ALIVE_KEY = 'ingestion.alive';
export const BEAT_MS = 60_000;
/** Beats further apart than this leave a hole. */
const MAX_BEAT_GAP_MS = 2.5 * BEAT_MS;
/** A window counts when ingestion was up for this much of it. */
const NEEDED_MS = WINDOW_MS - 3 * BEAT_MS;

export interface Alive {
  /** First sign ever, ms. Null when there is none. */
  since: number | null;
  /** [from, to] in ms, oldest first. */
  ranges: [number, number][];
}

const parse = (value: unknown): Alive => {
  const stored = (value ?? {}) as Partial<Alive>;
  return { since: stored.since ?? null, ranges: stored.ranges ?? [] };
};

/** The sign after one more beat. */
export function withBeat(alive: Alive, now: number): Alive {
  const oldest = now - HISTORY_DAYS * 86_400_000;
  const ranges = alive.ranges.filter(([, to]) => to >= oldest).map((r): [number, number] => [...r]);
  const last = ranges[ranges.length - 1];
  if (last && now - last[1] <= MAX_BEAT_GAP_MS) last[1] = Math.max(last[1], now);
  else ranges.push([now - BEAT_MS, now]);
  return { since: alive.since ?? now - BEAT_MS, ranges };
}

/**
 * Whether what was counted in the window can be trusted. Since the detector
 * watches (`watchedSince`), and since there are signs at all, only a sign says
 * so; what is older than both is taken as it is.
 */
export function isKnown(alive: Alive, start: number, watchedSince: number): boolean {
  const end = start + WINDOW_MS;
  let covered = 0;
  for (const [from, to] of alive.ranges) covered += Math.max(0, Math.min(end, to) - Math.max(start, from));
  if (covered >= NEEDED_MS) return true;
  return start < watchedSince && (alive.since === null || start < alive.since);
}

export async function loadAlive(): Promise<Alive> {
  const row = await db.selectFrom('system_settings').select('value').where('key', '=', ALIVE_KEY).executeTakeFirst();
  return parse(row?.value);
}

export async function beat(now = new Date()): Promise<void> {
  await db.transaction().execute(async (trx) => {
    // Several backends may beat at once.
    await sql`SELECT pg_advisory_xact_lock(hashtext('logtide:ingestion-alive'))`.execute(trx);
    const row = await trx.selectFrom('system_settings').select('value').where('key', '=', ALIVE_KEY).executeTakeFirst();
    const value = JSON.stringify(withBeat(parse(row?.value), now.getTime()));
    await trx
      .insertInto('system_settings')
      .values({ key: ALIVE_KEY, value, description: 'When ingestion was able to take logs', updated_by: null })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value, updated_at: now }))
      .execute();
  });
}

/** Beats once a minute while the storage answers. Returns how to stop. */
export function startIngestionBeat(): () => void {
  const once = async () => {
    try {
      if ((await reservoir.healthCheck()).status !== 'unhealthy') await beat();
    } catch (error) {
      console.error('[IngestionBeat] failed:', error instanceof Error ? error.message : error);
    }
  };
  void once();
  const timer = setInterval(once, BEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}
