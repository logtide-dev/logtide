/** Windows and state of the volume detectors. Every query is scoped to an organization. */
import { sql } from 'kysely';
import { db } from '../../../../database/connection.js';
import { WINDOW_MS, type AnomalyKind, type Window } from '../../../anomaly/types.js';
import { serviceKey, type WatchedService } from './config.js';

const WRITE_ROWS = 2_000;

export interface Episode {
  startedAt: string;
  lastAt: string;
  /** Its detection is stored: it is told once. */
  announced: boolean;
  /** The channels heard of it, so they hear when it is over. */
  told: boolean;
  /** The detection of the episode, for the TLP label of an incident an analyst put it in. */
  detectionId?: string;
}

export interface ServiceState {
  open: Partial<Record<AnomalyKind, Episode>>;
  /** Enough history to be judged. */
  ready: boolean;
  /** A silence would be noticed now. */
  silence: boolean;
  /** When there will be enough history, while there is not. */
  readyAt: string | null;
  /** Start of the oldest window kept. */
  first?: string | null;
  /** Per local day: windows kept and those with a log, so they need not be read again. */
  days?: Record<string, [number, number]>;
}

export interface StateRow extends WatchedService {
  watchedSince: Date;
  judgedUntil: Date | null;
  delayWindows: number;
  state: ServiceState;
}

export interface Hold {
  reason: 'ingestion' | 'together';
  since: string;
  services: string[];
  told: boolean;
}

export interface Runtime {
  judgedUntil?: string;
  lastPassAt?: string;
  /** How long the last pass took for this detector. */
  costMs?: number;
  hold?: Hold | null;
  unreadable?: { since: string; told: boolean } | null;
}

export interface StoredWindow extends Window {
  /** The count first read, when the window had just closed. */
  firstTotal: number;
}

export const emptyState = (): ServiceState => ({ open: {}, ready: false, silence: false, readyAt: null });

export async function loadStates(organizationId: string, detectorId: string): Promise<Map<string, StateRow>> {
  const rows = await db
    .selectFrom('service_volume_states')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', detectorId)
    .execute();
  return new Map(
    rows.map((r) => {
      const row: StateRow = {
        projectId: r.project_id,
        service: r.service,
        watchedSince: new Date(r.watched_since),
        judgedUntil: r.judged_until ? new Date(r.judged_until) : null,
        delayWindows: r.delay_windows,
        state: { ...emptyState(), ...(r.episodes as Partial<ServiceState>) },
      };
      return [serviceKey(row), row];
    }),
  );
}

export async function saveState(organizationId: string, detectorId: string, row: StateRow): Promise<void> {
  const values = {
    judged_until: row.judgedUntil,
    delay_windows: row.delayWindows,
    episodes: JSON.stringify(row.state),
  };
  await db
    .insertInto('service_volume_states')
    .values({
      organization_id: organizationId,
      detector_id: detectorId,
      project_id: row.projectId,
      service: row.service,
      watched_since: row.watchedSince,
      ...values,
    })
    .onConflict((oc) => oc.columns(['detector_id', 'project_id', 'service']).doUpdateSet(values))
    .execute();
}

/** What a detector no longer watches goes, counts included. */
export async function forgetServices(organizationId: string, detectorId: string, services: WatchedService[]): Promise<void> {
  for (const { projectId, service } of services) {
    for (const table of ['service_volume_states', 'service_volume_windows'] as const) {
      await db
        .deleteFrom(table)
        .where('organization_id', '=', organizationId)
        .where('detector_id', '=', detectorId)
        .where('project_id', '=', projectId)
        .where('service', '=', service)
        .execute();
    }
  }
}

/** Ranges of window starts to read, ms, half open. Overlaps are merged. */
export function mergeRanges(ranges: [number, number][]): [number, number][] {
  const merged: [number, number][] = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/** The stored windows of these services within the ranges, per service, oldest first. */
export async function loadWindows(
  organizationId: string,
  detectorId: string,
  services: WatchedService[],
  ranges: [number, number][],
): Promise<Map<string, StoredWindow[]>> {
  const merged = mergeRanges(ranges);
  if (services.length === 0 || merged.length === 0) return new Map();
  // One index probe per service and range, one row per service back.
  const result = await sql<{
    project_id: string;
    service: string;
    starts: number[];
    totals: number[];
    errors: number[];
    firsts: number[];
    flags: number[];
  }>`
    SELECT s.project_id, s.service,
           array_agg(extract(epoch FROM w.window_start)::float8 ORDER BY w.window_start) AS starts,
           array_agg(w.total::float8 ORDER BY w.window_start) AS totals,
           array_agg(w.errors::float8 ORDER BY w.window_start) AS errors,
           array_agg(COALESCE(w.first_total, w.total)::float8 ORDER BY w.window_start) AS firsts,
           array_agg(w.anomalous::int + 2 * w.in_incident::int ORDER BY w.window_start) AS flags
    FROM unnest(${services.map((s) => s.projectId)}::uuid[], ${services.map((s) => s.service)}::text[])
           AS s(project_id, service)
    CROSS JOIN unnest(${merged.map((r) => new Date(r[0]))}::timestamptz[], ${merged.map((r) => new Date(r[1]))}::timestamptz[])
           AS r(from_at, to_at)
    CROSS JOIN LATERAL (
      SELECT window_start, total, errors, first_total, anomalous, in_incident
      FROM service_volume_windows
      WHERE organization_id = ${organizationId}::uuid AND detector_id = ${detectorId}::uuid
        AND project_id = s.project_id AND service = s.service
        AND window_start >= r.from_at AND window_start < r.to_at
      OFFSET 0
    ) w
    GROUP BY s.project_id, s.service`.execute(db);
  return new Map(
    result.rows.map((r) => [
      serviceKey({ projectId: r.project_id, service: r.service }),
      r.starts.map((start, i) => ({
        start: new Date(start * 1000),
        total: r.totals[i],
        errors: r.errors[i],
        firstTotal: r.firsts[i],
        anomalous: (r.flags[i] & 1) > 0,
        incident: (r.flags[i] & 2) > 0,
      })),
    ]),
  );
}

/** Inserts or brings up to date. The count first seen stays as it was. */
export async function saveWindows(
  organizationId: string,
  detectorId: string,
  windows: (StoredWindow & WatchedService)[],
): Promise<void> {
  for (let i = 0; i < windows.length; i += WRITE_ROWS) {
    await db
      .insertInto('service_volume_windows')
      .values(
        windows.slice(i, i + WRITE_ROWS).map((w) => ({
          organization_id: organizationId,
          detector_id: detectorId,
          project_id: w.projectId,
          service: w.service,
          window_start: w.start,
          total: w.total,
          errors: w.errors,
          first_total: w.firstTotal,
          anomalous: !!w.anomalous,
          in_incident: !!w.incident,
        })),
      )
      .onConflict((oc) =>
        oc.columns(['detector_id', 'project_id', 'service', 'window_start']).doUpdateSet((eb) => ({
          total: eb.ref('excluded.total'),
          errors: eb.ref('excluded.errors'),
          anomalous: eb.ref('excluded.anomalous'),
          in_incident: eb.ref('excluded.in_incident'),
        })),
      )
      .execute();
  }
}

export async function pruneWindows(before: Date): Promise<void> {
  // tenant-scope-ok: expiry of counts older than five weeks, of every organization
  await db.deleteFrom('service_volume_windows').where('window_start', '<', new Date(before.getTime() - WINDOW_MS)).execute();
}

export async function saveRuntime(organizationId: string, detectorId: string, runtime: Runtime): Promise<void> {
  await db
    .updateTable('detectors')
    .set({ runtime: JSON.stringify(runtime) })
    .where('organization_id', '=', organizationId)
    .where('id', '=', detectorId)
    .execute();
}
