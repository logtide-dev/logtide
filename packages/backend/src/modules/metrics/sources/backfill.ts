/**
 * Fills metric_sources with the points stored before it existed (upgrade to
 * 1.9, or a change of storage engine), newest first, in slices of at most an
 * hour. Run by the worker, one at a time across workers (lease), and resting
 * between slices: the history of a small server is read at a fraction of one
 * query, never all at once. Pages read the part not reached yet from the
 * points, as they always did.
 */
import { sql } from 'kysely';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { STORAGE_ENGINE } from '../../../database/storage-config.js';
import { RUN_GAP_MS, storable, writeSourceRuns } from './registry.js';

const MIN_SLICE_MS = 60_000;
/** Rest after a slice, times what the slice took: about a fifth of one query at a time. */
const REST_FACTOR = 4;
const MAX_REST_MS = 5 * 60_000;
const LEASE_MS = 5 * 60_000;

/** At most RUN_GAP_MS: the first and last point of a slice then bound a run. Halved when a slice fails (a timeout). */
let sliceMs = RUN_GAP_MS;

/**
 * One slice. Returns how long to wait before the next, or null when there is
 * nothing left to do (or another worker is at it).
 */
export async function backfillMetricSources(now: number = Date.now()): Promise<number | null> {
  await sql`INSERT INTO metric_sources_state (id, engine) VALUES (1, ${STORAGE_ENGINE}) ON CONFLICT (id) DO NOTHING`.execute(db);
  const oldest = await db.selectFrom('organizations').select((eb) => eb.fn.max('retention_days').as('days')).executeTakeFirst();
  const end = now - Number(oldest?.days ?? 0) * 86_400_000;

  const state = await db
    .updateTable('metric_sources_state')
    .set({ lease_until: new Date(now + LEASE_MS) })
    .where('id', '=', 1)
    .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', new Date(now))]))
    .where((eb) => eb.or([eb('engine', '!=', STORAGE_ENGINE), eb('covered_from', 'is', null), eb('covered_from', '>', new Date(end))]))
    .returning(['engine', 'covered_from'])
    .executeTakeFirst();
  if (!state) return null;

  try {
    let covered = state.covered_from === null ? now : new Date(state.covered_from).getTime();
    if (state.engine !== STORAGE_ENGINE) {
      // The rows describe the points of another engine.
      await db.transaction().execute(async (trx) => {
        await trx.updateTable('metric_sources_state').set({ engine: STORAGE_ENGINE, covered_from: null }).where('id', '=', 1).execute();
        // tenant-scope-ok: the whole table is rebuilt
        await trx.deleteFrom('metric_sources').execute();
      });
      covered = now;
    }
    const from = Math.max(end, covered - sliceMs);
    const started = Date.now();
    // tenant-scope-ok: the worker fills in every project of the instance
    const projects = await db.selectFrom('projects').select('id').execute();
    let found = 0;
    if (projects.length > 0) {
      const { series } = await reservoir.getMetricSourceSeries({
        projectId: projects.map((p) => p.id),
        from: new Date(from),
        to: new Date(covered),
        keys: ['host.name', 'service.name'],
      });
      found = series.length;
      await writeSourceRuns(
        series
          .filter((s) => storable(s.metricName, s.values['host.name'], s.values['service.name']))
          .map((s) => ({
            projectId: s.projectId,
            host: s.values['host.name'],
            service: s.values['service.name'],
            metric: s.metricName,
            first: s.firstSeen.getTime(),
            last: s.lastSeen.getTime(),
          })),
      );
    }
    // Retention may have moved past `from` meanwhile; the next call sees it.
    await db.updateTable('metric_sources_state').set({ covered_from: new Date(from) }).where('id', '=', 1).execute();
    sliceMs = Math.min(RUN_GAP_MS, sliceMs * 2);
    return found === 0 ? 0 : Math.min(MAX_REST_MS, Math.max(250, (Date.now() - started) * REST_FACTOR));
  } catch (error) {
    sliceMs = Math.max(MIN_SLICE_MS, sliceMs / 2);
    throw error;
  } finally {
    await db.updateTable('metric_sources_state').set({ lease_until: null }).where('id', '=', 1).execute();
  }
}
