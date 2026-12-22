/** The scores as the pages read them, computed from the stored detections. */
import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import type { Severity, DetectionSourceKind, IncidentStatus } from '@logtide/shared';
import { sourceId, sourceIdOf, sourceOf } from '../detection-source.js';
import { groupedScore } from './grouped.js';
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
  MAX_HISTORY,
  ownKeys,
  scoredEntities,
  statusVersion,
  type EntityRef,
  type KeyFacts,
  type ProjectHistoryRow,
} from './history.js';
import { HALF_LIFE_HOURS, HISTORY_HOURS, POINTS, scoreAt } from './score.js';
import { loadRiskSettings, scoredSince, type RiskSettings } from './settings.js';
import type { EntityType } from './types.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The list reads the newest detections of the window, in pages, up to this many. */
const LIST_LIMIT = 100_000;
const LIST_PAGE = 10_000;
/** A computed list is shown for this long. */
const LIST_TTL_MS = 60_000;
const YIELD_EVERY = 200;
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

interface Computed {
  entities: EntitySummary[];
  /** True when older detections were left out, and since when the others were read. */
  truncated: boolean;
  readFrom: string | null;
}

const computed = new Map<string, { key: string; at: number; result: Promise<Computed> }>();
let queue: Promise<unknown> = Promise.resolve();

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

type Noisy = Awaited<ReturnType<typeof noisyDetail>>;
/** Pages of very noisy entities, kept as long as the list, by organization. */
const noisyPages = new Map<string, Map<string, { version: string; result: Promise<Noisy> }>>();

/** Call when a reset, a group or a switch changes what the pages of an organization say. */
export function forgetEntities(organizationId: string): void {
  computed.delete(organizationId);
  noisyPages.delete(organizationId);
}

/** Computed once a minute, and again as soon as somebody resolves, reopens or marks an incident. */
async function noisyPage(opts: Parameters<typeof noisyDetail>[0]): Promise<Noisy> {
  const version = await statusVersion(db, opts.organizationId);
  const pages = noisyPages.get(opts.organizationId) ?? new Map<string, { version: string; result: Promise<Noisy> }>();
  noisyPages.set(opts.organizationId, pages);
  const key = JSON.stringify([opts.projectId, opts.entity.type, opts.entity.value, opts.since.getTime(), opts.limit]);
  const known = pages.get(key);
  if (known && known.version === version) return known.result;
  const entry = { version, result: noisyDetail(opts) };
  pages.set(key, entry);
  const drop = () => {
    if (pages.get(key) === entry) pages.delete(key);
  };
  // A sum that did not come in time is asked again.
  entry.result.then((found) => (found ? void setTimeout(drop, LIST_TTL_MS).unref() : drop()), drop);
  return entry.result;
}

/**
 * Every entity of an organization. Kept for a minute, and only one computation
 * runs at a time in this process, whoever asks and however often.
 */
function allEntities(organizationId: string, settings: RiskSettings): Promise<Computed> {
  const key = `${settings.entitiesSince?.getTime()}|${settings.usersSince?.getTime()}`;
  const known = computed.get(organizationId);
  if (known && known.key === key && Date.now() - known.at < LIST_TTL_MS) return known.result;

  const result = queue.then(() => computeEntities(organizationId, settings));
  queue = result.catch(() => undefined);
  const entry = { key, at: Date.now(), result };
  computed.set(organizationId, entry);
  result.then(
    () => {
      entry.at = Date.now();
      setTimeout(() => {
        if (computed.get(organizationId) === entry) computed.delete(organizationId);
      }, LIST_TTL_MS).unref();
    },
    () => {
      if (computed.get(organizationId) === entry) computed.delete(organizationId);
    }
  );
  return result;
}

async function computeEntities(organizationId: string, settings: RiskSettings): Promise<Computed> {
  const at = await databaseNow(db);
  const rows: ProjectHistoryRow[] = [];
  let truncated = false;
  for (let offset = 0; ; offset += LIST_PAGE) {
    const page = await loadHistory(db, {
      organizationId,
      at,
      windowMs: HISTORY_HOURS * HOUR_MS + DAY_MS,
      limit: LIST_PAGE,
      offset,
    });
    rows.push(...page);
    if (page.length < LIST_PAGE) break;
    if (rows.length >= LIST_LIMIT) {
      truncated = true;
      break;
    }
  }
  const now = atLeast(at, rows);
  const byEntity = new Map<string, { projectId: string | null; entity: EntityRef; rows: ProjectHistoryRow[] }>();
  for (const row of rows) {
    for (const entity of scoredEntities(row.entities)) {
      if (!scoredSince(settings, entity.type)) continue;
      const id = factsId(row.projectId, entityId(entity));
      const known = byEntity.get(id) ?? { projectId: row.projectId, entity, rows: [] };
      known.rows.push(row);
      byEntity.set(id, known);
    }
  }

  const [keys, resets, groups] = await Promise.all([
    loadKeyFacts(db, organizationId),
    loadResets(db, organizationId),
    listGroups(organizationId),
  ]);
  const standingOf = standings(groups);
  const before = new Date(now.getTime() - DAY_MS);

  const summaries: EntitySummary[] = [];
  let done = 0;
  for (const { projectId, entity, rows: own } of byEntity.values()) {
    if (++done % YIELD_EVERY === 0) await breathe();
    const standing = standingOf(entity.type, entity.value);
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
  const readFrom = truncated ? rows[rows.length - 1].detection.recordedAt.toISOString() : null;
  return { entities: summaries, truncated, readFrom };
}

export async function listEntities(opts: {
  organizationId: string;
  projectIds?: string[];
  types: EntityType[];
  search?: string;
  includeExcluded: boolean;
  limit: number;
  offset: number;
}): Promise<{ entities: EntitySummary[]; total: number; truncated: boolean; readFrom: string | null }> {
  const settings = await loadRiskSettings(db, opts.organizationId);
  const types = new Set(opts.types.filter((type) => scoredSince(settings, type)));
  if (types.size === 0) return { entities: [], total: 0, truncated: false, readFrom: null };

  const all = await allEntities(opts.organizationId, settings);
  const projects = opts.projectIds && new Set(opts.projectIds);
  const search = opts.search?.toLowerCase();
  const found = all.entities.filter(
    (e) =>
      types.has(e.type) &&
      (!projects || (e.projectId !== null && projects.has(e.projectId))) &&
      (!search || e.value.toLowerCase().includes(search)) &&
      (opts.includeExcluded || !e.excluded)
  );
  return {
    entities: found.slice(opts.offset, opts.offset + opts.limit),
    total: found.length,
    truncated: all.truncated,
    readFrom: all.readFrom,
  };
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
  /** Only the newest detections could be read: the score is not exact and opens nothing by itself. */
  partial: boolean;
  /** Points that sit in open incidents about somebody else, and do not count towards opening. */
  pointsElsewhere: number;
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
  const cut = rows.length >= MAX_HISTORY && rows[rows.length - 1].detection.recordedAt.getTime() > now.getTime() - HISTORY_HOURS * HOUR_MS;
  if (cut) {
    const noisy = await noisyPage({ organizationId, projectId, entity, since, at: now, limit: opts.limit });
    if (noisy) {
      return {
        ...noisy,
        threshold: standing.threshold,
        excluded: standing.excluded,
        countingFrom: since.toISOString(),
        resets: history.manual.map((r) => ({ at: r.at.toISOString(), by: r.by, reason: r.reason })),
      };
    }
  }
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
    partial: cut,
    pointsElsewhere: current.contributions.reduce((sum, c) => {
      const incident = byId.get(c.detectionId)!;
      return incident.incidentId && !history.own.has(incident.incidentId) ? sum + c.points : sum;
    }, 0),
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

/**
 * The page of an entity with more detections than can be read: the database
 * computes the score and picks the largest detections. No trend: it would take
 * one computation per point. Null when the database did not answer in time.
 */
async function noisyDetail(opts: {
  organizationId: string;
  projectId: string | null;
  entity: EntityRef;
  since: Date;
  at: Date;
  limit: number;
}) {
  const asked = { ...opts, top: opts.limit };
  const found = await groupedScore(db, asked);
  if (!found) return null;
  const before = await groupedScore(db, { ...opts, at: new Date(opts.at.getTime() - DAY_MS) });

  const details = found.top.length
    ? await db
        .selectFrom('detection_events')
        .select(['id', 'rule_title', 'service', 'sigma_rule_id', 'detector_id', 'external_rule_id'])
        .where('organization_id', '=', opts.organizationId)
        .where('id', '=', sql<string>`ANY(${found.top.map((t) => t.id)}::uuid[])`)
        .execute()
    : [];
  const byId = new Map(details.map((d) => [d.id, d]));
  // Values are before the multiplier and the cap on file changes: scale them by what both did.
  const raw = found.terms.reduce((sum, t) => sum + POINTS[t.severity] * 0.5 ** (t.ageHours / HALF_LIFE_HOURS) * t.inverse, 0);
  const scale = raw > 0 ? found.shown.score / raw : 0;
  const contributions = found.top.flatMap((t) => {
    const row = byId.get(t.id);
    if (!row) return [];
    return {
      detectionId: t.id,
      ruleId: sourceIdOf(row),
      sourceKind: sourceOf(row).kind,
      ruleTitle: row.rule_title,
      service: row.service,
      severity: t.severity,
      at: t.at.toISOString(),
      repeat: t.repeat,
      points: Math.floor(t.value * scale),
      incidentId: t.incidentId,
    };
  });
  const total = found.terms.reduce((sum, t) => sum + t.detections, 0);
  const incidentIds = [...new Set(found.terms.flatMap((t) => t.incidentId ?? []))];
  const incidents = incidentIds.length
    ? await db
        .selectFrom('incidents')
        .select(['id', 'title', 'status'])
        .where('organization_id', '=', opts.organizationId)
        .where('id', 'in', incidentIds)
        .orderBy('created_at', 'desc')
        .limit(20)
        .execute()
    : [];
  return {
    projectId: opts.projectId,
    type: opts.entity.type,
    value: opts.entity.value,
    score: found.shown.score,
    previousScore: before?.shown.score ?? found.shown.score,
    multiplier: found.shown.multiplier,
    tactics: found.shown.tactics,
    partial: false,
    pointsElsewhere: found.shown.score - found.opening.score,
    contributions,
    otherContributions: total - contributions.length,
    otherPoints: found.shown.score - contributions.reduce((sum, c) => sum + c.points, 0),
    history: [] as { at: string; score: number }[],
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
