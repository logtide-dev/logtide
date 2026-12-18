/**
 * Fills metric_sources with points no backend wrote it for, newest first, in
 * slices of at most an hour: the history stored before it existed (upgrade to
 * 1.9, a change of storage engine), points of a clock that runs ahead stored
 * before the upgrade, and holes (an older version running for a while, a
 * backend that died with rows not written; see startMetricSources). Run by the
 * worker, and for short holes by the backends too (a setup without a worker),
 * one at a time across processes (lease), resting between slices: the
 * history of a small server is read at a fraction of one query, never all at
 * once. Pages read what is not filled in yet from the points.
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
/** Points no clock should send past; the registry ignores them too. */
const FAR_FUTURE = new Date(Date.UTC(2200, 0, 1));

/** At most RUN_GAP_MS: the first and last point of a slice then bound a run. Halved when a slice fails (a timeout). */
let sliceMs = RUN_GAP_MS;

async function projectIds(): Promise<string[]> {
  // tenant-scope-ok: the worker fills in every project of the instance
  return (await db.selectFrom('projects').select('id').execute()).map((p) => p.id);
}

/** Reads [from, to] from the points and writes it; returns how many series it found. */
async function fill(projects: string[], from: number, to: number): Promise<number> {
  if (projects.length === 0) return 0;
  const { series } = await reservoir.getMetricSourceSeries({
    projectId: projects,
    from: new Date(from),
    to: new Date(to),
    keys: ['host.name', 'service.name'],
  });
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
  return series.length;
}

/**
 * One slice. Returns how long to wait before the next, or null when there is
 * nothing left to do (or another worker is at it).
 */
export async function backfillMetricSources(
  now: number = Date.now(),
  /** Backends: only holes up to this long, never the history. */
  options: { holesUpToMs?: number } = {},
): Promise<number | null> {
  const holesOnly = options.holesUpToMs !== undefined;
  // The newest hole first: the most recent pages read it.
  const hole = await db
    .selectFrom('metric_source_holes')
    .selectAll()
    .$if(holesOnly, (q) => q.where(sql<boolean>`hole_to - hole_from <= ${options.holesUpToMs ?? 0} * interval '1 millisecond'`))
    .orderBy('hole_to', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (holesOnly && !hole) return null;
  await sql`INSERT INTO metric_sources_state (id, engine) VALUES (1, ${STORAGE_ENGINE}) ON CONFLICT (id) DO NOTHING`.execute(db);
  const oldest = await db.selectFrom('organizations').select((eb) => eb.fn.max('retention_days').as('days')).executeTakeFirst();
  const end = holesOnly ? now : now - Number(oldest?.days ?? 0) * 86_400_000;

  const state = await db
    .updateTable('metric_sources_state')
    .set({ lease_until: new Date(now + LEASE_MS) })
    .where('id', '=', 1)
    .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', new Date(now))]))
    .where((eb) =>
      eb.or([
        eb('engine', '!=', STORAGE_ENGINE),
        eb('covered_from', 'is', null),
        eb('covered_from', '>', new Date(end)),
        ...(hole ? [eb.val(true)] : []),
      ]),
    )
    .returning(['engine', 'covered_from'])
    .executeTakeFirst();
  if (!state) return null;

  const started = Date.now();
  try {
    const projects = await projectIds();
    let found: number;
    if (!holesOnly && (state.engine !== STORAGE_ENGINE || state.covered_from === null)) {
      if (state.engine !== STORAGE_ENGINE) {
        // The rows describe the points of another engine.
        await db.transaction().execute(async (trx) => {
          // tenant-scope-ok: the whole table is rebuilt
          await trx.deleteFrom('metric_sources').execute();
        });
      }
      // The history goes back from the newest point stored, which a clock
      // ahead can have put after now.
      let newest = now;
      if (projects.length > 0) {
        const { series } = await reservoir.getMetricSourceSeries({ projectId: projects, from: new Date(now), to: FAR_FUTURE, keys: ['host.name', 'service.name'] });
        for (const s of series) newest = Math.max(newest, s.lastSeen.getTime() + 1);
      }
      await db
        .updateTable('metric_sources_state')
        .set({ engine: STORAGE_ENGINE, covered_from: new Date(newest) })
        .where('id', '=', 1)
        .execute();
      // tenant-scope-ok: the history starts over, so does every hole
      await db.deleteFrom('metric_source_holes').execute();
      return 0;
    }
    if (hole) {
      // Holes first: they are recent, and pages read them as 1.8 did until then.
      const holeTo = new Date(hole.hole_to).getTime();
      const from = Math.max(new Date(hole.hole_from).getTime(), holeTo - sliceMs);
      found = await fill(projects, from, holeTo);
      if (from <= new Date(hole.hole_from).getTime()) {
        await db.deleteFrom('metric_source_holes').where('id', '=', hole.id).execute();
      } else {
        await db.updateTable('metric_source_holes').set({ hole_to: new Date(from) }).where('id', '=', hole.id).execute();
      }
    } else if (holesOnly || state.covered_from === null) {
      return null;
    } else {
      const covered = new Date(state.covered_from).getTime();
      const from = Math.max(end, covered - sliceMs);
      found = await fill(projects, from, covered);
      // Retention may have moved past `from` meanwhile; the next call sees it.
      await db.updateTable('metric_sources_state').set({ covered_from: new Date(from) }).where('id', '=', 1).execute();
    }
    sliceMs = Math.min(RUN_GAP_MS, sliceMs * 2);
    return found === 0 ? 0 : Math.min(MAX_REST_MS, Math.max(250, (Date.now() - started) * REST_FACTOR));
  } catch (error) {
    sliceMs = Math.max(MIN_SLICE_MS, sliceMs / 2);
    throw error;
  } finally {
    await db.updateTable('metric_sources_state').set({ lease_until: null }).where('id', '=', 1).execute();
  }
}
