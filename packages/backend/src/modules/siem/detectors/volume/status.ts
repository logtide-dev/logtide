/** What a volume detector is doing, service by service, for the pages. */
import { db } from '../../../../database/connection.js';
import type { AnomalyKind } from '../../../anomaly/types.js';
import { WINDOW_MS } from '../../../anomaly/types.js';
import { DetectorError } from '../types.js';
import { loadAlive } from './alive.js';
import { serviceKey, volumeConfigSchema } from './config.js';
import { HISTORY_DAYS } from './history.js';
import { loadStates, type Runtime, type ServiceState } from './store.js';

export type ServiceStatus = 'starting' | 'learning' | 'watching' | 'anomalous' | 'project_removed';

export interface ServiceStatusView {
  projectId: string;
  projectName: string | null;
  service: string;
  status: ServiceStatus;
  /** When there will be enough history, while learning. */
  readyAt: string | null;
  /** Whether a silence would be noticed at this hour. */
  silence: 'told' | 'not_told';
  open: { kind: AnomalyKind; since: string; lastAt: string }[];
  /** Its logs arrive this late; it is judged that much later. */
  delayMinutes: number;
}

export interface VolumeStatusView {
  services: ServiceStatusView[];
  hold: { reason: 'ingestion' | 'together'; since: string; services: string[] } | null;
  /** Since when counts could not be read. */
  unreadableSince: string | null;
  lastPassAt: string | null;
  /** Last sign that logs could be received. Windows without one are not judged. */
  lastReceivingAt: string | null;
  retention: { days: number; shorterThanHistory: boolean };
}

function statusOf(state: ServiceState | undefined): ServiceStatus {
  if (!state) return 'starting';
  if (Object.keys(state.open).length) return 'anomalous';
  return state.ready ? 'watching' : 'learning';
}

export async function volumeStatus(organizationId: string, detectorId: string): Promise<VolumeStatusView> {
  const detector = await db
    .selectFrom('detectors as d')
    .innerJoin('organizations as o', 'o.id', 'd.organization_id')
    .select(['d.config', 'd.runtime', 'o.retention_days'])
    .where('d.organization_id', '=', organizationId)
    .where('d.id', '=', detectorId)
    .where('d.type', '=', 'log_volume')
    .executeTakeFirst();
  if (!detector) throw new DetectorError('Detector not found', 404);
  const config = volumeConfigSchema.parse(detector.config);
  const projects = await db
    .selectFrom('projects')
    .select(['id', 'name'])
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .execute();
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const states = await loadStates(organizationId, detectorId);
  const runtime = (detector.runtime ?? {}) as Runtime;

  const lastSign = (await loadAlive()).ranges.at(-1)?.[1];

  return {
    services: config.services.map((watched) => {
      const row = states.get(serviceKey(watched));
      const projectName = names.get(watched.projectId) ?? null;
      return {
        ...watched,
        projectName,
        status: projectName === null ? 'project_removed' : statusOf(row?.state),
        readyAt: row?.state.readyAt ?? null,
        silence: row?.state.silence ? 'told' : 'not_told',
        open: Object.entries(row?.state.open ?? {}).map(([kind, e]) => ({
          kind: kind as AnomalyKind,
          since: e.startedAt,
          lastAt: e.lastAt,
        })),
        delayMinutes: ((row?.delayWindows ?? 0) * WINDOW_MS) / 60_000,
      };
    }),
    hold: runtime.hold ? { reason: runtime.hold.reason, since: runtime.hold.since, services: runtime.hold.services } : null,
    unreadableSince: runtime.unreadable?.since ?? null,
    lastPassAt: runtime.lastPassAt ?? null,
    lastReceivingAt: lastSign ? new Date(lastSign).toISOString() : null,
    retention: { days: detector.retention_days, shorterThanHistory: detector.retention_days < HISTORY_DAYS },
  };
}

/** For the list of detectors. */
export async function volumeSummaries(organizationId: string, ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const summaries = new Map<string, Record<string, unknown>>();
  for (const id of ids) {
    const status = await volumeStatus(organizationId, id);
    const count = (wanted: ServiceStatus) => status.services.filter((s) => s.status === wanted).length;
    summaries.set(id, {
      services: status.services.length,
      watching: count('watching'),
      learning: count('learning') + count('starting'),
      anomalous: count('anomalous'),
      held: status.hold?.reason ?? null,
    });
  }
  return summaries;
}
