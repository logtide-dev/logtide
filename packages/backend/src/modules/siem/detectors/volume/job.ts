/**
 * The pass of the volume detectors: reads the counts of the windows just
 * closed, judges them, and tells what started and what is over.
 *
 * One worker at a time does the pass. It can be run again at any moment: what
 * was judged and told is stored, and a window is judged once.
 */
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { Severity } from '@logtide/shared';
import { db } from '../../../../database/connection.js';
import { bufferBacklogMs } from '../../../../database/reservoir.js';
import { backtestInThread } from '../../../anomaly/backtest-thread.js';
import {
  addWindow,
  baselineAt,
  emptyHistory,
  localSlot,
  MIN_HISTORY_MS,
  neededRanges,
  type History,
} from '../../../anomaly/baseline.js';
import { arrivalDelay, evaluatePair, LIMITS, REARM_WINDOWS } from '../../../anomaly/evaluate.js';
import { readableUntil, readLogWindows, sinceFirstSeen, type LogWindowsSource } from '../../../anomaly/log-windows.js';
import { WINDOW_MS, type AnomalyKind } from '../../../anomaly/types.js';
import { recordDetections } from '../../grouping/record.js';
import { isKnown, loadAlive, type Alive } from './alive.js';
import { serviceKey, volumeConfigSchema, type VolumeConfig, type WatchedService } from './config.js';
import { HISTORY_DAYS, readableFrom } from './history.js';
import { forgetNoticeClaims, queueVolumeNotice, resendPendingNotices, type Notify, type VolumeNotice } from './notify.js';
import {
  emptyState,
  forgetServices,
  loadStates,
  loadWindows,
  pruneWindows,
  saveRuntime,
  saveState,
  saveWindows,
  type Episode,
  type Hold,
  type Runtime,
  type StateRow,
  type StoredWindow,
} from './store.js';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Windows read again each pass, for logs that arrived late. */
const RECHECK = 8;
/** A pass after a stop judges what it missed, but tells only what still holds. */
const CATCH_UP_MS = HOUR_MS;
/** Services falling silent together are one thing gone wrong, not many. */
const TOGETHER = 3;
/** The same across organizations: then it is this installation. */
const TOGETHER_EVERYWHERE = 5;
const TROUBLE_LOOKBACK_MS = 30 * 60_000;
const BACKLOG_MS = 5 * 60_000;
const UNREADABLE_AFTER_MS = HOUR_MS;
/** More than this to catch up on, and everything kept is read. */
const SAMPLED_SPAN_MS = 6 * HOUR_MS;
/** A silence with no log for this long is now taken as usual. */
const SILENT_GIVES_UP_MS = DAY_MS;
/** Counts are read this many services at a time, with a look at the time between reads. */
const SERVICES_PER_READ = 25;
/** Time one organization may take in a pass: the rest of its services wait for the next minute. */
const ORGANIZATION_BUDGET_MS = 20_000;

export interface PassOptions {
  now?: Date;
  notify?: Notify;
  source?: LogWindowsSource;
  /** Tests of one detector need not judge the others. */
  organizationIds?: string[];
  /** How long the ingestion buffer is behind, ms. */
  backlog?: () => Promise<number>;
  /** Time one organization may take. */
  budgetMs?: number;
}

export interface PassResult {
  /** False when another worker holds the pass. */
  ran: boolean;
  detectors: number;
  /** Stored windows read to judge. */
  windowsRead: number;
}

interface DetectorRow {
  id: string;
  organization_id: string;
  state: 'test' | 'production';
  severity: Severity;
  config: Record<string, unknown>;
  channel_ids: string[] | null;
  runtime: unknown;
  retention_days: number;
}

interface Judged {
  row: StateRow;
  projectName: string;
  anomalies: { kind: AnomalyKind; at: Date }[];
  /** End of the last window judged. */
  end: Date;
  /** The last two windows judged both hold logs. */
  writing: boolean;
  /** Silent in the last window. */
  silentNow: boolean;
}

interface Evaluated {
  detector: DetectorRow;
  config: VolumeConfig;
  runtime: Runtime;
  services: Judged[];
  unreadable: boolean;
  windowsRead: number;
  /** Work left for the next pass: the organization used up its time. */
  partial: boolean;
  /** Not every watched service is among `services`. */
  incomplete: boolean;
  costMs: number;
}

export async function runVolumePass(options: PassOptions = {}): Promise<PassResult> {
  // A session lock: a worker that dies loses it with its connection.
  return db.connection().execute(async (connection) => {
    const lock = await sql<{ got: boolean }>`
      SELECT pg_try_advisory_lock(hashtext('logtide:volume-detectors')) AS got`.execute(connection);
    if (!lock.rows[0]?.got) return { ran: false, detectors: 0, windowsRead: 0 };
    try {
      await resendPendingNotices().catch((error) =>
        console.error('[VolumeDetector] pending notices:', error instanceof Error ? error.message : error),
      );
      return { ran: true, ...(await pass(options)) };
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtext('logtide:volume-detectors'))`.execute(connection);
    }
  });
}

async function pass({
  now = new Date(),
  notify = queueVolumeNotice,
  source,
  organizationIds,
  backlog = bufferBacklogMs,
  budgetMs = ORGANIZATION_BUDGET_MS,
}: PassOptions): Promise<Omit<PassResult, 'ran'>> {
  const target = readableUntil(now);
  let query = db
    .selectFrom('detectors as d')
    .innerJoin('organizations as o', 'o.id', 'd.organization_id')
    .select([
      'd.id',
      'd.organization_id',
      'd.state',
      'd.severity',
      'd.config',
      'd.channel_ids',
      'd.runtime',
      'o.retention_days',
    ])
    // tenant-scope-ok: system job over the detectors of every organization
    .where('d.type', '=', 'log_volume')
    .where('d.state', 'in', ['test', 'production'])
    .where('o.deleted_at', 'is', null)
    .orderBy('d.created_at');
  if (organizationIds) query = query.where('d.organization_id', 'in', organizationIds);
  const active = (await query.execute()) as DetectorRow[];
  const due = active.filter((d) => {
    const until = ((d.runtime ?? {}) as Runtime).judgedUntil;
    return !until || new Date(until) < target;
  });
  if (due.length === 0) return { detectors: 0, windowsRead: 0 };
  let windowsRead = 0;

  const alive = await loadAlive();
  const organizations = new Map<string, DetectorRow[]>();
  for (const d of due) organizations.set(d.organization_id, [...(organizations.get(d.organization_id) ?? []), d]);
  // The quickest first: a tenant that costs much waits for the others, not they for it.
  const costOf = (list: DetectorRow[]) => list.reduce((n, d) => n + (((d.runtime ?? {}) as Runtime).costMs ?? 0), 0);
  const inOrder = [...organizations.values()].sort((a, b) => costOf(a) - costOf(b));

  const evaluated: Evaluated[] = [];
  const lastPass = (d: DetectorRow) => ((d.runtime ?? {}) as Runtime).lastPassAt ?? '';
  for (const detectors of inOrder) {
    detectors.sort((a, b) => lastPass(a).localeCompare(lastPass(b)));
    const deadline = Date.now() + budgetMs;
    for (const [index, detector] of detectors.entries()) {
      // The first always gets a turn, so that there is progress at every pass.
      if (index > 0 && Date.now() >= deadline) break;
      try {
        const result = await evaluate(detector, now, target, alive, deadline, source);
        if (result) {
          evaluated.push(result);
          windowsRead += result.windowsRead;
        }
      } catch (error) {
        console.error(`[VolumeDetector] detector ${detector.id} failed:`, error instanceof Error ? error.message : error);
      }
    }
  }

  const previous = previousHolds(active);
  // Organizations of which this pass did not see every watched service.
  const seen = new Set(evaluated.map((e) => e.detector.id));
  const incomplete = new Set(
    [...active.filter((d) => !seen.has(d.id)), ...evaluated.filter((e) => e.incomplete).map((e) => e.detector)].map(
      (d) => d.organization_id,
    ),
  );
  const holds = await decideHolds(evaluated, now, backlog, previous, incomplete);
  for (const item of evaluated) {
    try {
      await tell(item, holds.get(item.detector.organization_id) ?? null, now, notify);
    } catch (error) {
      console.error(`[VolumeDetector] detector ${item.detector.id} failed:`, error instanceof Error ? error.message : error);
    }
  }
  await tellHolds(evaluated, holds, previous, now, notify);

  const expired = new Date(now.getTime() - HISTORY_DAYS * DAY_MS);
  await pruneWindows(expired);
  await forgetNoticeClaims(expired);
  return { detectors: evaluated.length, windowsRead };
}

/** The services of the configuration whose project is still there. */
async function watched(detector: DetectorRow, config: VolumeConfig) {
  const projects = await db
    .selectFrom('projects')
    .select(['id', 'name'])
    .where('organization_id', '=', detector.organization_id)
    .where('deleted_at', 'is', null)
    .execute();
  const names = new Map(projects.map((p) => [p.id, p.name]));
  return { names, services: config.services.filter((s) => names.has(s.projectId)) };
}

async function evaluate(
  detector: DetectorRow,
  now: Date,
  target: Date,
  alive: Alive,
  deadline: number,
  source?: LogWindowsSource,
): Promise<Evaluated | null> {
  const started = Date.now();
  const parsed = volumeConfigSchema.safeParse(detector.config);
  if (!parsed.success) return null;
  const config = parsed.data;
  const organizationId = detector.organization_id;
  const { names, services } = await watched(detector, config);

  const states = await loadStates(organizationId, detector.id);
  const wanted = new Set(services.map(serviceKey));
  const gone = [...states.values()].filter((s) => !wanted.has(serviceKey(s)));
  if (gone.length) await forgetServices(organizationId, detector.id, gone);
  const incidents = await openIncidents(organizationId, services);
  const earliest = readableFrom(now, detector.retention_days);

  const rows = services.map(
    (s): StateRow =>
      states.get(serviceKey(s)) ?? {
        ...s,
        watchedSince: now,
        judgedUntil: null,
        delayWindows: 0,
        state: emptyState(),
      },
  );
  const stored = await loadNeeded(detector, config, rows, now, target);
  await markIncidents(detector, incidents);

  const result: Evaluated = {
    detector,
    config,
    runtime: (detector.runtime ?? {}) as Runtime,
    services: [],
    unreadable: false,
    windowsRead: [...stored.values()].reduce((n, windows) => n + windows.length, 0),
    partial: false,
    incomplete: false,
    costMs: 0,
  };

  let judgedOne = false;
  for (const { group, waiting } of readGroups(rows, target)) {
    if (judgedOne && Date.now() >= deadline) {
      result.incomplete = true;
      result.partial ||= waiting;
      continue;
    }
    const from = group[0].judgedUntil
      ? new Date(
          Math.max(
            earliest.getTime(),
            group.reduce((min, r) => Math.min(min, r.judgedUntil!.getTime()), Infinity) - RECHECK * WINDOW_MS,
          ),
        )
      : earliest;
    let read;
    try {
      read = await readLogWindows(
        { projectId: group[0].projectId, services: group.map((r) => r.service), from, to: target },
        source,
      );
    } catch (error) {
      console.error(`[VolumeDetector] counts of project ${group[0].projectId} not read:`, error instanceof Error ? error.message : error);
      result.unreadable = true;
      continue;
    }
    for (const row of group) {
      if (judgedOne && Date.now() >= deadline) {
        result.incomplete = true;
        result.partial ||= waiting;
        break;
      }
      judgedOne = true;
      const judged = await judgeService(
        detector,
        config,
        row,
        stored.get(serviceKey(row)) ?? [],
        read.get(row.service)!,
        incidents,
        target,
        alive,
      );
      result.services.push({ ...judged, projectName: names.get(row.projectId)! });
    }
  }
  result.costMs = Date.now() - started;
  return result;
}

/**
 * The reads of a detector, in the order they are worth doing: first the watched
 * services with a window to judge (the longest waiting before), then those never
 * looked at, then those already up to date.
 */
function readGroups(rows: StateRow[], target: Date): { group: StateRow[]; waiting: boolean }[] {
  const behind = (row: StateRow) =>
    row.judgedUntil !== null && row.judgedUntil.getTime() < target.getTime() - row.delayWindows * WINDOW_MS;
  const pending = rows.filter(behind).sort((a, b) => a.judgedUntil!.getTime() - b.judgedUntil!.getTime());
  const fresh = rows.filter((r) => r.judgedUntil === null);
  const current = rows.filter((r) => r.judgedUntil !== null && !behind(r));
  return [pending, fresh, current].flatMap((list, order) => {
    const projects = new Map<string, StateRow[]>();
    for (const row of list) projects.set(row.projectId, [...(projects.get(row.projectId) ?? []), row]);
    return [...projects.values()].flatMap((services) =>
      Array.from({ length: Math.ceil(services.length / SERVICES_PER_READ) }, (_, i) => ({
        group: services.slice(i * SERVICES_PER_READ, (i + 1) * SERVICES_PER_READ),
        waiting: order < 2,
      })),
    );
  });
}

/**
 * What the judgements of this pass read, not the five weeks of every service:
 * the windows since the last pass, and the same hour over the past weeks.
 */
async function loadNeeded(
  detector: DetectorRow,
  config: VolumeConfig,
  rows: StateRow[],
  now: Date,
  target: Date,
): Promise<Map<string, StoredWindow[]>> {
  const oldest = now.getTime() - HISTORY_DAYS * DAY_MS;
  const groups = new Map<number, StateRow[]>();
  for (const row of rows) {
    // 0: never looked at (again after a switch on), all that is kept is read.
    const since = row.judgedUntil?.getTime() ?? 0;
    groups.set(since, [...(groups.get(since) ?? []), row]);
  }
  const stored = new Map<string, StoredWindow[]>();
  for (const [since, group] of groups) {
    const end = now.getTime() + DAY_MS;
    let ranges: [number, number][] = [[oldest, end]];
    if (since && target.getTime() - since <= SAMPLED_SPAN_MS) {
      const recent = since - (RECHECK + 1) * WINDOW_MS;
      ranges = [[recent, end]];
      // Each hour that will be judged: the delay of a late sender moves them back a little.
      const delay = group.reduce((max, r) => Math.max(max, r.delayWindows), 0);
      for (let at = since - (delay + 2) * WINDOW_MS; at < target.getTime(); at += WINDOW_MS) {
        for (const [from, to] of neededRanges(new Date(at), config.timezone)) {
          if (to > oldest && from < recent) ranges.push([Math.max(from, oldest), to]);
        }
      }
    }
    for (const [key, windows] of await loadWindows(detector.organization_id, detector.id, group, ranges)) {
      stored.set(key, windows);
    }
  }
  return stored;
}

/** Windows inside an open incident stay out of the reference, also those not read now. */
async function markIncidents(detector: DetectorRow, incidents: OpenIncident[]): Promise<void> {
  for (const incident of incidents) {
    await db
      .updateTable('service_volume_windows')
      .set({ in_incident: true })
      .where('organization_id', '=', detector.organization_id)
      .where('detector_id', '=', detector.id)
      .where('service', 'in', incident.services)
      .where('window_start', '>', new Date(incident.from.getTime() - WINDOW_MS))
      .where('in_incident', '=', false)
      .execute();
  }
}

interface OpenIncident {
  services: string[];
  from: Date;
}

async function openIncidents(organizationId: string, services: WatchedService[]): Promise<OpenIncident[]> {
  if (services.length === 0) return [];
  const rows = await db
    .selectFrom('incidents')
    .select(['affected_services', 'created_at'])
    .where('organization_id', '=', organizationId)
    .where('status', 'not in', ['resolved', 'false_positive'])
    .where(sql<boolean>`affected_services && ${[...new Set(services.map((s) => s.service))]}::text[]`)
    .execute();
  return rows
    .filter((r) => r.affected_services?.length)
    .map((r) => ({ services: r.affected_services!, from: new Date(r.created_at) }));
}

/** Brings the stored windows of a service up to date and judges the new ones. */
async function judgeService(
  detector: DetectorRow,
  config: VolumeConfig,
  row: StateRow,
  before: StoredWindow[],
  read: { start: Date; total: number; errors: number }[],
  incidents: OpenIncident[],
  target: Date,
  alive: Alive,
): Promise<Omit<Judged, 'projectName'>> {
  const windows = new Map(before.map((w) => [w.start.getTime(), w]));
  const changed = new Set<StoredWindow>();
  // What is kept per day, so that judging does not read every window again.
  const days = row.judgedUntil && row.state.days ? { ...row.state.days } : {};
  if (!row.judgedUntil) for (const window of before) countWindow(days, config.timezone, window.start, 1, window.total > 0);
  let first = row.judgedUntil && row.state.first ? new Date(row.state.first).getTime() : (before[0]?.start.getTime() ?? null);
  let arrived = false;
  // Before its first log a service is not silent: there is nothing to store.
  for (const window of first !== null ? read : sinceFirstSeen(read)) {
    const known = windows.get(window.start.getTime());
    // Without a sign that logs could arrive, nothing is known: not even that there were none.
    if (!known && !isKnown(alive, window.start.getTime(), row.watchedSince.getTime())) continue;
    if (!known) {
      const added = { ...window, firstTotal: window.total };
      windows.set(window.start.getTime(), added);
      changed.add(added);
      countWindow(days, config.timezone, window.start, 1, window.total > 0);
      first = Math.min(first ?? Infinity, window.start.getTime());
    } else if (known.total !== window.total || known.errors !== window.errors) {
      countWindow(days, config.timezone, window.start, 0, window.total > 0, known.total > 0);
      arrived ||= window.total > known.total;
      known.total = window.total;
      known.errors = window.errors;
      changed.add(known);
    }
  }
  const all = [...windows.values()].sort((a, b) => a.start.getTime() - b.start.getTime());
  const mine = incidents.filter((i) => i.services.includes(row.service));
  for (const window of all) {
    if (!window.incident && mine.some((i) => window.start.getTime() + WINDOW_MS > i.from.getTime())) {
      window.incident = true;
      changed.add(window);
    }
  }

  const history = emptyHistory(config.timezone);
  for (const window of all) addWindow(history, window);
  // Only part of the windows was read: the counts per day and the oldest one are kept apart.
  const today = localSlot(target, config.timezone).day;
  for (const day of Object.keys(days)) if (Number(day) < today - HISTORY_DAYS) delete days[day];
  history.days = new Map(Object.entries(days).map(([day, [windows, writing]]) => [Number(day), { windows, writing }]));
  if (first !== null) history.first = first;
  row.state.days = days;
  row.state.first = first === null ? null : new Date(first).toISOString();
  const anomalies: Judged['anomalies'] = [];
  let end = target;

  if (!row.judgedUntil) {
    // The first look only marks what was unusual, so it stays out of the reference. Nothing is told.
    const trial = await backtestInThread(all, config.sensitivity, config.timezone);
    const flagged = new Set(trial.anomalous.map((d) => d.getTime()));
    // Already going on at the switch on: it began before, so it is never told.
    const ongoing = trial.episodes.at(-1);
    if (ongoing && (flagged.has(target.getTime() - WINDOW_MS) || flagged.has(target.getTime() - 2 * WINDOW_MS))) {
      row.state.open[ongoing.kind] = {
        startedAt: ongoing.at.toISOString(),
        lastAt: new Date(target.getTime() - WINDOW_MS).toISOString(),
        announced: true,
        told: false,
      };
    }
    for (const window of all) {
      const anomalous = flagged.has(window.start.getTime());
      if (!!window.anomalous !== anomalous) {
        window.anomalous = anomalous;
        changed.add(window);
      }
    }
    row.judgedUntil = target;
  } else {
    const recent = all.slice(-RECHECK);
    const lag = Math.min(
      RECHECK,
      arrivalDelay(recent.map((w) => ({ ...w, total: w.firstTotal })), recent),
    );
    // A delay grows only when something does arrive late: a sender that stops is not one falling behind.
    row.delayWindows = arrived ? lag : Math.min(lag, row.delayWindows);
    end = new Date(target.getTime() - row.delayWindows * WINDOW_MS);
    for (let at = row.judgedUntil.getTime(); at < end.getTime(); at += WINDOW_MS) {
      const previous = windows.get(at - WINDOW_MS);
      const window = windows.get(at);
      if (!previous || !window) continue;
      const { kind } = evaluatePair(history, [previous, window], config.sensitivity);
      if (!kind) continue;
      for (const w of [previous, window]) {
        if (!w.anomalous) {
          w.anomalous = true;
          changed.add(w);
        }
      }
      // Both windows after the switch on: the past is never told.
      if (previous.start >= row.watchedSince) anomalies.push({ kind, at: window.start });
    }
    if (end > row.judgedUntil) row.judgedUntil = end;
  }

  await saveWindows(
    detector.organization_id,
    detector.id,
    [...changed].map((w) => ({ ...w, projectId: row.projectId, service: row.service })),
  );

  const last = windows.get(end.getTime() - WINDOW_MS);
  const earlier = windows.get(end.getTime() - 2 * WINDOW_MS);
  Object.assign(row.state, readiness(history, end, config));
  return {
    row,
    anomalies,
    end,
    writing: !!last && !!earlier && last.total > 0 && earlier.total > 0,
    silentNow: anomalies.some((a) => a.kind === 'silent' && a.at.getTime() === end.getTime() - WINDOW_MS),
  };
}

/** Adds a window to the counts of its local day, or records that it now holds a log or not. */
function countWindow(
  days: Record<string, [number, number]>,
  zone: string,
  start: Date,
  added: 0 | 1,
  writes: boolean,
  wrote = false,
): void {
  const day = String(localSlot(start, zone).day);
  const [windows, writing] = days[day] ?? [0, 0];
  days[day] = [windows + added, writing + Number(writes) - Number(wrote)];
}

/** Whether the service can be judged now, and its silence noticed. */
function readiness(history: History, end: Date, config: VolumeConfig) {
  const baseline = baselineAt(history, new Date(end.getTime() - WINDOW_MS));
  return {
    ready: !!baseline,
    silence:
      !!baseline &&
      baseline.silenceTellable &&
      baseline.silenceMedian >= LIMITS[config.sensitivity].minSilenceMedian,
    readyAt: baseline || !Number.isFinite(history.first) ? null : new Date(history.first + MIN_HISTORY_MS).toISOString(),
  };
}

/** Which organizations have their silences held, and why. */
async function decideHolds(
  evaluated: Evaluated[],
  now: Date,
  backlog: () => Promise<number>,
  previous: Map<string, PreviousHold>,
  incomplete: Set<string>,
): Promise<Map<string, Omit<Hold, 'told' | 'since'>>> {
  const byOrganization = new Map<string, Judged[]>();
  for (const item of evaluated) {
    const id = item.detector.organization_id;
    byOrganization.set(id, [...(byOrganization.get(id) ?? []), ...item.services]);
  }
  const counts = [...byOrganization].map(([id, services]) => ({
    id,
    silent: services.filter((s) => s.silentNow).map((s) => s.row.service),
    tellable: services.filter((s) => s.silentNow || s.row.state.silence).length,
  }));
  const silentOnes = counts.filter((c) => c.silent.length > 0);
  const holds = new Map<string, Omit<Hold, 'told' | 'since'>>();
  /**
   * A pass that did not see every service cannot say that they write again:
   * the hold stays while the last window kept of one of them is empty.
   */
  const keepUnseen = async () => {
    for (const id of byOrganization.keys()) {
      const before = previous.get(id)?.hold;
      if (!before || holds.has(id) || !incomplete.has(id)) continue;
      if (await stillSilent(id, before.services)) holds.set(id, { reason: before.reason, services: before.services });
    }
    return holds;
  };
  if (silentOnes.length === 0) return keepUnseen();

  const silent = silentOnes.reduce((n, c) => n + c.silent.length, 0);
  const tellable = counts.reduce((n, c) => n + c.tellable, 0);
  const everywhere =
    silentOnes.length > 1 && silent >= TOGETHER_EVERYWHERE && silent * 2 >= tellable;
  const behind = everywhere || (await backlog().catch(() => 0)) > BACKLOG_MS;

  const refused = new Set(
    (
      await db
        .selectFrom('metering_events')
        .select('organization_id')
        .distinct()
        .where('organization_id', 'in', silentOnes.map((c) => c.id))
        .where('type', '=', 'ingestion.storage_failed')
        .where('time', '>=', new Date(now.getTime() - TROUBLE_LOOKBACK_MS))
        .where(sql<boolean>`metadata->>'reason' = 'unavailable'`)
        .execute()
    ).map((r) => r.organization_id),
  );

  for (const { id, silent: services, tellable: of } of silentOnes) {
    if (behind || refused.has(id)) holds.set(id, { reason: 'ingestion', services });
    else if (services.length >= TOGETHER && services.length * 2 >= of) holds.set(id, { reason: 'together', services });
  }
  return keepUnseen();
}

async function stillSilent(organizationId: string, services: string[]): Promise<boolean> {
  const { rows } = await sql<{ total: number }>`
    SELECT DISTINCT ON (detector_id, project_id, service) total
    FROM service_volume_windows
    WHERE organization_id = ${organizationId}::uuid AND service = ANY(${services}::text[])
    ORDER BY detector_id, project_id, service, window_start DESC`.execute(db);
  return rows.some((r) => Number(r.total) === 0);
}

interface PreviousHold {
  /** The detector that keeps it. */
  detector: DetectorRow;
  hold: Hold;
}

/** The holds the channels were told of, per organization. */
function previousHolds(detectors: DetectorRow[]): Map<string, PreviousHold> {
  const holds = new Map<string, PreviousHold>();
  for (const detector of detectors) {
    const hold = ((detector.runtime ?? {}) as Runtime).hold;
    if (hold?.told) holds.set(detector.organization_id, { detector, hold });
  }
  return holds;
}

const clock = (date: Date | string, zone: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(
    new Date(date),
  );

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32);

const TITLES: Record<AnomalyKind, string> = {
  high: 'Unusually many logs',
  errors: 'Unusually many errors',
  silent: 'No logs',
};

function notice(
  item: Evaluated,
  service: Judged,
  kind: AnomalyKind,
  { startedAt, detectionId }: Pick<Episode, 'startedAt' | 'detectionId'>,
  over: boolean,
): VolumeNotice {
  const name = `${service.row.service} (${service.projectName})`;
  // The windows start a quarter before the one that confirms.
  const since = clock(new Date(new Date(startedAt).getTime() - WINDOW_MS), item.config.timezone);
  const what: Record<AnomalyKind, string> = {
    high: `${name} is writing far more logs than usual for this hour, since ${since} (${item.config.timezone}).`,
    errors: `${name} is logging far more errors than usual for this hour, since ${since} (${item.config.timezone}).`,
    silent: `${name} has written no logs since ${since} (${item.config.timezone}), when it usually does.`,
  };
  return {
    organizationId: item.detector.organization_id,
    detectorId: item.detector.id,
    projectId: service.row.projectId,
    severity: item.detector.severity,
    channelIds: item.detector.channel_ids ?? [],
    action: over ? 'resolve' : 'trigger',
    detectionId,
    // Ids and keys stay in the logs of the channels: the name of the service does not go there.
    key: `${item.detector.id}:${service.row.projectId}:${hashOf(service.row.service)}:${kind}:${startedAt}`,
    title: over ? `Over: ${TITLES[kind].toLowerCase()} for ${name}` : `${TITLES[kind]}: ${name}`,
    message: over ? `${name} is no longer unusual. The anomaly began ${since} (${item.config.timezone}).` : what[kind],
  };
}

/** The same episode gets the same id, however often it is stored. */
function episodeId(detectorId: string, row: StateRow, kind: AnomalyKind, startedAt: string): string {
  const hex = hashOf(`${detectorId}:${row.projectId}:${row.service}:${kind}:${startedAt}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Stores the detection of a new episode and returns its id. Null when an exception takes it. */
async function record(
  item: Evaluated,
  service: Judged,
  kind: AnomalyKind,
  startedAt: string,
  message: string,
): Promise<string | null> {
  const { detector } = item;
  const identity = episodeId(detector.id, service.row, kind, startedAt);
  const entity = { type: 'service' as const, value: service.row.service, isPublicIp: false };
  const outcome = await recordDetections({
    organizationId: detector.organization_id,
    projectId: service.row.projectId,
    logs: [
      {
        id: identity,
        service: service.row.service,
        level: kind === 'errors' ? 'error' : 'warn',
        message,
        time: new Date(),
      } as never,
    ],
    matches: [
      {
        source: { kind: 'detector', detectorId: detector.id },
        logIndex: 0,
        ruleTitle: `${TITLES[kind]}: ${service.row.service}`,
        ruleLevel: detector.severity,
        matchedFields: { kind, service: service.row.service },
      },
    ],
    entities: () => ({ primary: entity, all: [entity] }),
    // A second time, after a crash before the state was saved, stores nothing.
    job: { id: `volume:${identity}`, queuedAt: new Date(startedAt) },
  });
  // In test it is stored apart, which is stored all the same.
  return outcome.ids[0] ?? outcome.testIds[0];
}

/** Opens and closes the episodes of each service and tells the channels. */
async function tell(
  item: Evaluated,
  hold: Omit<Hold, 'told' | 'since'> | null,
  now: Date,
  notify: Notify,
): Promise<void> {
  const { detector } = item;
  const production = detector.state === 'production';
  let fired = false;

  for (const service of item.services) {
    const { row, end } = service;
    const open = row.state.open;
    const lastWindow = end.getTime() - WINDOW_MS;
    const close = async (kind: AnomalyKind) => {
      const episode = open[kind]!;
      delete open[kind];
      if (episode.told && production) await notify(notice(item, service, kind, episode, true));
    };

    for (const { kind, at } of service.anomalies) {
      if (kind === 'silent' && hold) continue;
      const episode = open[kind];
      if (episode && at.getTime() - new Date(episode.lastAt).getTime() <= (REARM_WINDOWS + 1) * WINDOW_MS) {
        episode.lastAt = at.toISOString();
        continue;
      }
      if (episode) await close(kind);
      open[kind] = { startedAt: at.toISOString(), lastAt: at.toISOString(), announced: false, told: false };
    }

    for (const kind of Object.keys(open) as AnomalyKind[]) {
      const episode = open[kind]!;
      const quiet = lastWindow - new Date(episode.lastAt).getTime();
      const over =
        kind === 'silent'
          ? (service.writing && quiet > 0) || quiet > SILENT_GIVES_UP_MS
          : quiet > REARM_WINDOWS * WINDOW_MS;
      // What started while nothing was judging, and still holds, is told. What is past is not.
      if (!episode.announced && end.getTime() - new Date(episode.lastAt).getTime() <= CATCH_UP_MS && !over) {
        const message = notice(item, service, kind, episode, false);
        const id = await record(item, service, kind, episode.startedAt, message.message);
        const kept = id !== null;
        if (kept && production) {
          episode.detectionId = id;
          await notify({ ...message, detectionId: id });
        }
        episode.announced = true;
        episode.told = kept && production;
        fired ||= kept;
      }
      if (over) await close(kind);
    }

    await saveState(detector.organization_id, detector.id, row);
  }

  if (fired) {
    await db
      .updateTable('detectors')
      .set({ last_fired_at: now })
      .where('organization_id', '=', detector.organization_id)
      .where('id', '=', detector.id)
      .execute();
  }
}

/** One notice per organization when silences are held, one when they no longer are. */
async function tellHolds(
  evaluated: Evaluated[],
  holds: Map<string, Omit<Hold, 'told' | 'since'>>,
  previous: Map<string, PreviousHold>,
  now: Date,
  notify: Notify,
): Promise<void> {
  const organizations = new Set(evaluated.map((e) => e.detector.organization_id));
  for (const organizationId of organizations) {
    const items = evaluated.filter((e) => e.detector.organization_id === organizationId);
    const primary = items.find((i) => i.detector.state === 'production');
    const hold = holds.get(organizationId);
    const holder = previous.get(organizationId);
    const before = holder?.hold;
    // Who speaks: a detector of this pass, else the one that keeps the hold.
    const speaker = primary?.detector ?? (holder?.detector.state === 'production' ? holder.detector : undefined);
    const since = before?.since ?? now.toISOString();
    let told = !!before;

    const send = async (action: 'trigger' | 'resolve', title: string, message: string) => {
      if (!speaker) return false;
      try {
        await notify({
          organizationId,
          detectorId: speaker.id,
          projectId: null,
          severity: speaker.severity,
          channelIds: speaker.channel_ids ?? [],
          action,
          key: `hold:${organizationId}:${since}`,
          title,
          message,
        });
        return true;
      } catch (error) {
        console.error('[VolumeDetector] hold notice failed:', error instanceof Error ? error.message : error);
        return false;
      }
    };

    if (hold && !before) {
      const names = [...new Set(hold.services)];
      const list = names.slice(0, 10).join(', ') + (names.length > 10 ? ` and ${names.length - 10} more` : '');
      told = await send(
        'trigger',
        hold.reason === 'ingestion' ? 'Log ingestion had trouble' : `${names.length} services stopped writing together`,
        hold.reason === 'ingestion'
          ? `LogTide had trouble receiving logs, so silences are not reported per service for now. Affected: ${list}.`
          : `These services stopped writing logs at about the same time: ${list}. This usually has one cause, so they are reported once.`,
      );
    } else if (!hold && before) {
      await send('resolve', 'Over: services silent together', 'Silences are reported per service again.');
      told = false;
    }

    // The hold moves to a detector of this pass: the one that kept it lets go.
    if (holder && !items.some((i) => i.detector.id === holder.detector.id)) {
      await saveRuntime(organizationId, holder.detector.id, { ...((holder.detector.runtime ?? {}) as Runtime), hold: null });
    }

    for (const item of items) {
      const runtime: Runtime = { ...item.runtime };
      runtime.hold = hold && item === (primary ?? items[0]) ? { ...hold, since, told } : null;
      if (item.unreadable) {
        const unreadable = runtime.unreadable ?? { since: now.toISOString(), told: false };
        if (!unreadable.told && now.getTime() - new Date(unreadable.since).getTime() >= UNREADABLE_AFTER_MS) {
          if (item.detector.state === 'production') {
            await notify({
              organizationId,
              detectorId: item.detector.id,
              projectId: null,
              severity: item.detector.severity,
              channelIds: item.detector.channel_ids ?? [],
              action: 'trigger',
              key: `unreadable:${item.detector.id}:${unreadable.since}`,
              title: 'Log volume cannot be checked',
              message: 'LogTide has not been able to count logs for an hour. Volume anomalies are not being checked.',
            });
          }
          unreadable.told = true;
        }
        runtime.unreadable = unreadable;
      } else {
        if (runtime.unreadable?.told && item.detector.state === 'production') {
          await notify({
            organizationId,
            detectorId: item.detector.id,
            projectId: null,
            severity: item.detector.severity,
            channelIds: item.detector.channel_ids ?? [],
            action: 'resolve',
            key: `unreadable:${item.detector.id}:${runtime.unreadable.since}`,
            title: 'Over: log volume cannot be checked',
            message: 'LogTide can count logs again. Volume anomalies are being checked.',
          });
        }
        runtime.unreadable = null;
      }
      runtime.lastPassAt = now.toISOString();
      runtime.costMs = item.costMs;
      // Left alone while a count could not be read or a service waits, so that the next pass comes back.
      if (!item.unreadable && !item.partial) runtime.judgedUntil = readableUntil(now).toISOString();
      await saveRuntime(organizationId, item.detector.id, runtime);
    }
  }
}
