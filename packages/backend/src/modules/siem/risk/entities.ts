/** The scores as the pages read them: computed from the stored detections each time. */
import { db } from '../../../database/connection.js';
import type { Severity, DetectionSourceKind, IncidentStatus } from '@logtide/shared';
import { sourceId } from '../detection-source.js';
import { riskKey } from '../grouping/key.js';
import { listGroups, standings } from './groups.js';
import {
  atLeast,
  databaseNow,
  entityHistory,
  entityId,
  factsId,
  isActive,
  loadHistory,
  loadKeyFacts,
  loadResets,
  ownKeys,
  scoredEntities,
  type EntityRef,
  type KeyFacts,
  type ProjectHistoryRow,
} from './history.js';
import { HISTORY_HOURS, scoreAt } from './score.js';
import { loadRiskSettings, scoredSince, type RiskSettings } from './settings.js';
import type { EntityType } from './types.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The list reads every detection of the window. */
const LIST_LIMIT = 500_000;
const TREND_STEP_MS = 6 * HOUR_MS;
const TREND_MS = 7 * DAY_MS;

export interface EntitySummary {
  projectId: string | null;
  type: EntityType;
  value: string;
  score: number;
  /** Score 24 hours ago, for the trend. */
  previousScore: number;
  threshold: number;
  excluded: boolean;
  tactics: string[];
  detections: number;
  lastDetectionAt: string;
  /** Open incident of the entity, if there is one. */
  incidentId: string | null;
}

/** The open incident of an entity, or else the one that holds most of its points. */
function openIncidentOf(
  projectId: string | null,
  entity: EntityRef,
  rows: ProjectHistoryRow[],
  counted: Map<string, number>,
  keys: Map<string, KeyFacts>
): string | null {
  for (const key of ownKeys(entity)) {
    const live = keys.get(factsId(projectId, key))?.live;
    if (live) return live.id;
  }
  const points = new Map<string, number>();
  for (const row of rows) {
    const value = counted.get(row.detection.id);
    if (value === undefined || !row.incidentId || row.incident!.source !== 'sigma' || !isActive(row.incident!)) continue;
    points.set(row.incidentId, (points.get(row.incidentId) ?? 0) + value);
  }
  return [...points].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null;
}

export async function listEntities(opts: {
  organizationId: string;
  projectIds?: string[];
  types: EntityType[];
  search?: string;
  includeExcluded: boolean;
  limit: number;
  offset: number;
}): Promise<{ entities: EntitySummary[]; total: number }> {
  const settings = await loadRiskSettings(db, opts.organizationId);
  const types = new Set(opts.types.filter((type) => scoredSince(settings, type)));
  if (types.size === 0) return { entities: [], total: 0 };

  const at = await databaseNow(db);
  const rows = await loadHistory(db, {
    organizationId: opts.organizationId,
    projectIds: opts.projectIds,
    at,
    windowMs: HISTORY_HOURS * HOUR_MS + DAY_MS,
    limit: LIST_LIMIT,
  });
  const now = atLeast(at, rows);
  const search = opts.search?.toLowerCase();
  const byEntity = new Map<string, { projectId: string | null; entity: EntityRef; rows: ProjectHistoryRow[] }>();
  for (const row of rows) {
    for (const entity of scoredEntities(row.entities)) {
      if (!types.has(entity.type) || (search && !entity.value.toLowerCase().includes(search))) continue;
      const id = factsId(row.projectId, entityId(entity));
      const known = byEntity.get(id) ?? { projectId: row.projectId, entity, rows: [] };
      known.rows.push(row);
      byEntity.set(id, known);
    }
  }

  const [keys, resets, groups] = await Promise.all([
    loadKeyFacts(db, opts.organizationId),
    loadResets(db, opts.organizationId),
    listGroups(opts.organizationId),
  ]);
  const standingOf = standings(groups);
  const before = new Date(now.getTime() - DAY_MS);

  const summaries: EntitySummary[] = [];
  for (const { projectId, entity, rows: own } of byEntity.values()) {
    const standing = standingOf(entity.type, entity.value);
    if (standing.excluded && !opts.includeExcluded) continue;
    const history = entityHistory(projectId, entity, own, keys, resets, scoredSince(settings, entity.type)!);
    const current = scoreAt(history.detections, now, history.resets);
    const previous = scoreAt(
      history.detections.filter((d) => d.recordedAt <= before),
      before,
      history.resets
    );
    if (current.score === 0 && previous.score === 0) continue;
    const counted = new Map(current.contributions.map((c) => [c.detectionId, c.points]));
    const newest = own.find((r) => counted.has(r.detection.id)) ?? own[0];
    summaries.push({
      projectId,
      type: entity.type,
      value: entity.value,
      score: current.score,
      previousScore: previous.score,
      threshold: standing.threshold,
      excluded: standing.excluded,
      tactics: current.tactics,
      detections: current.contributions.length,
      lastDetectionAt: newest.detection.recordedAt.toISOString(),
      incidentId: openIncidentOf(projectId, entity, own, counted, keys),
    });
  }

  summaries.sort(
    (a, b) =>
      b.score - a.score ||
      b.previousScore - a.previousScore ||
      (a.value < b.value ? -1 : a.value > b.value ? 1 : 0) ||
      ((a.projectId ?? '') < (b.projectId ?? '') ? -1 : 1)
  );
  return { entities: summaries.slice(opts.offset, opts.offset + opts.limit), total: summaries.length };
}

export interface EntityDetail {
  projectId: string | null;
  type: EntityType;
  value: string;
  score: number;
  previousScore: number;
  threshold: number;
  excluded: boolean;
  multiplier: number;
  tactics: string[];
  countingFrom: string;
  /** Largest first. With `otherPoints` they add up to `score`. */
  contributions: {
    detectionId: string;
    ruleId: string;
    sourceKind: DetectionSourceKind;
    ruleTitle: string;
    service: string;
    severity: Severity;
    at: string;
    repeat: number;
    points: number;
    incidentId: string | null;
  }[];
  otherContributions: number;
  otherPoints: number;
  /** Score every 6 hours over the last 7 days, oldest first. */
  history: { at: string; score: number }[];
  resets: { at: string; by: string | null; reason: string | null }[];
  incidents: { id: string; title: string; status: IncidentStatus }[];
}

/** Null when this type is not scored. An entity with nothing to show has score 0. */
export async function entityDetail(opts: {
  organizationId: string;
  projectId: string | null;
  entity: EntityRef;
  limit: number;
  settings?: RiskSettings;
}): Promise<EntityDetail | null> {
  const { organizationId, projectId, entity } = opts;
  const settings = opts.settings ?? (await loadRiskSettings(db, organizationId));
  const since = scoredSince(settings, entity.type);
  if (!since) return null;

  const at = await databaseNow(db);
  const rows = await loadHistory(db, {
    organizationId,
    projectIds: [projectId],
    entities: [entity],
    at,
    windowMs: HISTORY_HOURS * HOUR_MS + TREND_MS,
  });
  const now = atLeast(at, rows);
  const [keys, resets, groups] = await Promise.all([
    loadKeyFacts(db, organizationId, ownKeys(entity)),
    loadResets(db, organizationId, [entity]),
    listGroups(organizationId),
  ]);
  const history = entityHistory(projectId, entity, rows, keys, resets, since);
  const standing = standings(groups)(entity.type, entity.value);
  const current = scoreAt(history.detections, now, history.resets);
  const scoreThen = (moment: Date) =>
    scoreAt(
      history.detections.filter((d) => d.recordedAt <= moment),
      moment,
      history.resets
    ).score;

  const byId = new Map(rows.map((r) => [r.detection.id, r]));
  const shown = current.contributions.slice(0, opts.limit);
  const rest = current.contributions.slice(opts.limit);

  const incidentIds = new Set<string>();
  const live = keys.get(factsId(projectId, riskKey(entity.type, entity.value)))?.live;
  if (live) incidentIds.add(live.id);
  for (const c of current.contributions) {
    const row = byId.get(c.detectionId)!;
    if (row.incidentId) incidentIds.add(row.incidentId);
  }
  const incidents = incidentIds.size
    ? await db
        .selectFrom('incidents')
        .select(['id', 'title', 'status'])
        .where('organization_id', '=', organizationId)
        .where('id', 'in', [...incidentIds])
        .orderBy('created_at', 'desc')
        .limit(20)
        .execute()
    : [];

  return {
    projectId,
    type: entity.type,
    value: entity.value,
    score: current.score,
    previousScore: scoreThen(new Date(now.getTime() - DAY_MS)),
    threshold: standing.threshold,
    excluded: standing.excluded,
    multiplier: current.multiplier,
    tactics: current.tactics,
    countingFrom: since.toISOString(),
    contributions: shown.map((c) => {
      const row = byId.get(c.detectionId)!;
      return {
        detectionId: c.detectionId,
        ruleId: sourceId(row.source),
        sourceKind: row.source.kind,
        ruleTitle: row.ruleTitle,
        service: row.service,
        severity: c.severity,
        at: c.at.toISOString(),
        repeat: c.repeat,
        points: c.points,
        incidentId: row.incidentId,
      };
    }),
    otherContributions: rest.length,
    otherPoints: rest.reduce((sum, c) => sum + c.points, 0),
    history: Array.from({ length: TREND_MS / TREND_STEP_MS + 1 }, (_, i) => {
      const moment = new Date(now.getTime() - TREND_MS + i * TREND_STEP_MS);
      return { at: moment.toISOString(), score: scoreThen(moment) };
    }),
    resets: history.manual.map((r) => ({ at: r.at.toISOString(), by: r.by, reason: r.reason })),
    incidents,
  };
}

export async function resetEntity(opts: {
  organizationId: string;
  projectId: string | null;
  entity: EntityRef;
  reason: string;
  userId: string;
}): Promise<void> {
  await db
    .insertInto('entity_risk_resets')
    .values({
      organization_id: opts.organizationId,
      project_id: opts.projectId,
      entity_type: opts.entity.type,
      entity_value: opts.entity.value,
      reason: opts.reason,
      reset_by: opts.userId,
    })
    .execute();
}
