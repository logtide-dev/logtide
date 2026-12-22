/**
 * The list people choose services from: what a detector would have said about
 * each in the past weeks. Stores nothing.
 */
import { db } from '../../../../database/connection.js';
import { backtestInThread } from '../../../anomaly/backtest-thread.js';
import { readableUntil, readLogWindows, sinceFirstSeen } from '../../../anomaly/log-windows.js';
import { WINDOW_MS, type AnomalyKind, type Sensitivity } from '../../../anomaly/types.js';
import { queryService } from '../../../query/service.js';
import { DetectorError } from '../types.js';
import type { WatchedService } from './config.js';
import { readableFrom } from './history.js';

const DAY_MS = 86_400_000;
/** Services listed: those that wrote in the last two weeks. */
const LISTED_DAYS = 14;
export const PREVIEW_SERVICES = 25;

export type SilenceAnswer = 'told' | 'partly' | 'not_told';

export interface ListedService extends WatchedService {
  projectName: string;
}

export interface ServicePreview extends WatchedService {
  /** Days of logs the answer rests on. */
  historyDays: number;
  /** False under 14 days: nothing can be said yet. */
  enough: boolean;
  alerts: number;
  episodes: { kind: AnomalyKind; at: string }[];
  recommended: boolean;
  reason: 'steady' | 'too_irregular' | 'not_enough_history';
  silence: SilenceAnswer;
}

async function projectsOf(organizationId: string) {
  return db
    .selectFrom('projects')
    .select(['id', 'name'])
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .execute();
}

export async function listServices(organizationId: string, projectId?: string, now = new Date()): Promise<ListedService[]> {
  const projects = (await projectsOf(organizationId)).filter((p) => !projectId || p.id === projectId);
  const from = new Date(now.getTime() - LISTED_DAYS * DAY_MS);
  const listed: ListedService[] = [];
  for (const project of projects) {
    for (const service of await queryService.getDistinctServices(project.id, from)) {
      listed.push({ projectId: project.id, projectName: project.name, service });
    }
  }
  return listed.sort((a, b) => a.projectName.localeCompare(b.projectName) || a.service.localeCompare(b.service));
}

export function silenceAnswer(coverage: number): SilenceAnswer {
  if (coverage >= 0.9) return 'told';
  return coverage > 0.1 ? 'partly' : 'not_told';
}

/** Organizations with a preview running: one at a time each, so that one cannot take the thread. */
const running = new Set<string>();

/** Services of projects that are not of the organization are left out. */
export async function previewServices(
  organizationId: string,
  input: { services: WatchedService[]; timezone: string; sensitivity: Sensitivity },
  now = new Date(),
): Promise<ServicePreview[]> {
  if (running.has(organizationId)) throw new DetectorError('A preview is already running, wait for it', 409);
  running.add(organizationId);
  try {
    return await preview(organizationId, input, now);
  } finally {
    running.delete(organizationId);
  }
}

async function preview(
  organizationId: string,
  input: { services: WatchedService[]; timezone: string; sensitivity: Sensitivity },
  now: Date,
): Promise<ServicePreview[]> {
  const organization = await db
    .selectFrom('organizations')
    .select('retention_days')
    .where('id', '=', organizationId)
    .executeTakeFirstOrThrow();
  const own = new Set((await projectsOf(organizationId)).map((p) => p.id));
  const from = readableFrom(now, organization.retention_days);
  const to = readableUntil(now);
  const results: ServicePreview[] = [];
  for (const { projectId, service } of input.services.slice(0, PREVIEW_SERVICES)) {
    if (!own.has(projectId)) continue;
    const read = await readLogWindows({ projectId, services: [service], from, to });
    const windows = sinceFirstSeen(read.get(service)!);
    const trial = await backtestInThread(windows, input.sensitivity, input.timezone);
    results.push({
      projectId,
      service,
      historyDays: Math.floor((windows.length * WINDOW_MS) / DAY_MS),
      enough: trial.enough,
      alerts: trial.alerts,
      episodes: trial.episodes.map((e) => ({ kind: e.kind, at: e.at.toISOString() })),
      recommended: trial.enough && !trial.irregular,
      reason: !trial.enough ? 'not_enough_history' : trial.irregular ? 'too_irregular' : 'steady',
      silence: silenceAnswer(trial.silenceCoverage),
    });
  }
  return results;
}
