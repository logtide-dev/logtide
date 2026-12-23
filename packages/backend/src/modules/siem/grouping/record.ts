import { randomUUID } from 'node:crypto';
import { sql, type Insertable } from 'kysely';
import { cleanJson } from '@logtide/reservoir';
import { normalizeTactic, SEVERITIES, type PackCategory, type Severity } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import type { DetectionEventsTable, TestDetectionsTable } from '../../../database/types.js';
import { storableText } from '../../log-pipeline/field-values.js';
import { SigmaDetectionEngine, type LogEntry } from '../../sigma/detection-engine.js';
import { partitionMatches } from '../../sigma/exceptions.js';
import { sigmaExceptionsService } from '../../sigma/exceptions-service.js';
import {
  SOURCE_COLUMNS,
  sourceColumns,
  sourceId,
  sourceIdOf,
  type DetectionSource,
  type SourceColumns,
} from '../detection-source.js';
import { entitiesOf, type DetectionEntity } from './entity.js';
import { groupingKey } from './key.js';
import { lockNames, type Trx } from './store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** log_id is not nullable; a log without a usable id still gets its detections. */
const NO_LOG_ID = '00000000-0000-0000-0000-000000000000';
const INSERT_ROWS = 1_000;
/** Clocks of the backend and of the worker are not the same. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** One match of a source on a log. A Sigma match can name its rule with `sigmaRuleId`. */
export type RecordedMatch = ({ sigmaRuleId: string } | { source: DetectionSource }) & {
  logIndex: number;
  ruleTitle: string;
  ruleLevel: string;
  mitreTactics?: string[];
  mitreTechniques?: string[];
  matchedFields?: Record<string, unknown>;
  /** Found by a rule, a mapping or an alias in its quiet period. */
  quiet?: boolean;
  /** Found by a rule in test: stored apart, in test_detections. */
  test?: boolean;
  /** Fields found under another name, for the exceptions. */
  aliased?: Record<string, unknown>;
  /** A detector that groups by something else than the usual entity. */
  groupBy?: { entity: DetectionEntity; key: string };
};

export interface RecordInput {
  organizationId: string;
  projectId: string | null;
  logs: LogEntry[];
  matches: RecordedMatch[];
  entities: (match: RecordedMatch) => ReturnType<typeof entitiesOf>;
  /** Of the queue job, to store nothing twice when it runs again. */
  job?: { id: string; queuedAt: Date };
}

export interface RecordOutcome {
  /** Detection id per match; null when the source no longer exists, is off or in test, or an exception took the match. */
  ids: (string | null)[];
  /** Per match, the row of test_detections when its rule or detector is in test, else null. */
  testIds: (string | null)[];
  /**
   * Per match: true when it opens nothing and notifies nobody, because it is
   * quiet (its rule, mapping or alias), because its rule or detector is in
   * test, or because an earlier run of the job stored it as such.
   */
  silent: boolean[];
}

const textOf = (value: unknown) => storableText(String(value ?? ''));

function severityOf(level: string): Severity {
  return (SEVERITIES as readonly string[]).includes(level) ? (level as Severity) : 'medium';
}

function timeOf(value: unknown): Date | null {
  if (value === undefined || value === null) return null;
  const date = new Date(value as string);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function entityColumns(found: { primary: DetectionEntity; all: DetectionEntity[] }) {
  return {
    entities: JSON.stringify(found.all),
    primary_entity_type: found.primary.type,
    primary_entity_value: found.primary.value,
  };
}

const sourceOfMatch = (match: RecordedMatch): DetectionSource =>
  'source' in match ? match.source : { kind: 'sigma', ruleId: match.sigmaRuleId };

/** What the source of a detection says about it. */
interface SourceInfo {
  id: string;
  description: string | null;
  mitre_tactics: string[] | null;
  mitre_techniques: string[] | null;
  category: PackCategory;
  quiet: boolean;
  /** In test, rule or detector: stored apart, where nothing groups, notifies, counts or scores. */
  test: boolean;
  /** Impossible travel: one user, one incident, whatever the address. */
  perUser?: boolean;
  /** False for a detector that opens no incident: it only tells its channels. */
  opens: boolean;
}

async function loadSources(organizationId: string, sources: DetectionSource[], now: Date): Promise<Map<string, SourceInfo>> {
  const idsOf = (kind: DetectionSource['kind']) => [...new Set(sources.filter((s) => s.kind === kind).map(sourceId))];
  const any = (ids: string[]) => sql<string>`ANY(${ids}::uuid[])`;
  const found = new Map<string, SourceInfo>();

  const ruleIds = idsOf('sigma');
  if (ruleIds.length > 0) {
    const rules = await db
      .selectFrom('sigma_rules')
      .select(['id', 'description', 'mitre_tactics', 'mitre_techniques', 'category', 'quiet_until', 'state'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', any(ruleIds))
      .execute();
    for (const rule of rules) {
      found.set(rule.id, {
        ...rule,
        category: rule.category ?? 'security',
        // The column too: the upgrade pass may have reached the rule after it was evaluated.
        quiet: !!rule.quiet_until && new Date(rule.quiet_until) > now,
        // Also a rule moved to test after it was evaluated.
        test: rule.state === 'test',
        opens: true,
      });
    }
  }

  const detectorIds = idsOf('detector');
  if (detectorIds.length > 0) {
    const detectors = await db
      .selectFrom('detectors')
      .select(['id', 'type', 'state', 'opens_incident'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', any(detectorIds))
      .where('state', 'in', ['test', 'production'])
      .execute();
    for (const detector of detectors) {
      found.set(detector.id, {
        id: detector.id,
        description: null,
        mitre_tactics: null,
        mitre_techniques: null,
        // Volume anomalies are about reliability: no security incidents.
        category: detector.type === 'log_volume' ? 'reliability' : 'security',
        quiet: false,
        test: detector.state === 'test',
        perUser: detector.type === 'impossible_travel',
        opens: detector.opens_incident,
      });
    }
  }

  const externalIds = idsOf('external');
  if (externalIds.length > 0) {
    const rules = await db
      .selectFrom('external_rules')
      .select(['id', 'description', 'mitre_tactics', 'mitre_techniques'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', any(externalIds))
      .execute();
    for (const rule of rules) found.set(rule.id, { ...rule, category: 'security', quiet: false, test: false, opens: true });
  }
  return found;
}

/**
 * Positions of the matches an exception takes. The Sigma job applies the
 * exceptions of its rules before it gets here; those of the other sources are
 * applied here. Fails toward alerting.
 */
async function excepted(input: RecordInput, now: Date): Promise<Set<number>> {
  const others = input.matches.flatMap((match, position) =>
    'source' in match && match.source.kind !== 'sigma'
      ? [{ source: match.source, logIndex: match.logIndex, aliased: match.aliased, position }]
      : []
  );
  if (others.length === 0) return new Set();
  try {
    const ids = [...new Set(others.map((m) => sourceId(m.source)))];
    const active = await sigmaExceptionsService.loadActiveForRules(input.organizationId, ids, now);
    if (active.size === 0) return new Set();
    const { kept, suppressed } = partitionMatches(others, input.logs, active, now, (m) => ({
      fields: SigmaDetectionEngine.flatten(input.logs[m.logIndex]),
      all: input.entities(input.matches[m.position]).all,
    }));
    await sigmaExceptionsService
      .recordHits(input.organizationId, suppressed, now)
      .catch((error) => console.error('[Detections] Error recording exception hits:', error));
    const stays = new Set(kept.map((m) => m.position));
    return new Set(others.filter((m) => !stays.has(m.position)).map((m) => m.position));
  } catch (error) {
    console.error('[Detections] Error applying exceptions, keeping all matches:', error);
    return new Set();
  }
}

/**
 * Stores the detections of a batch, all or none, each with its entities and
 * its grouping state: `pending` when it can count towards an incident,
 * `apart` for good otherwise. Those of rules and detectors in test go to
 * test_detections, which nothing groups or counts. Throws when they cannot be
 * stored.
 */
export async function recordDetections(input: RecordInput): Promise<RecordOutcome> {
  const { organizationId, projectId, logs, matches } = input;
  const now = new Date();
  const sources = await loadSources(organizationId, matches.map(sourceOfMatch), now);
  const infos = matches.map((m) => sources.get(sourceId(sourceOfMatch(m))));
  const inTest = matches.map((m, i) => m.test === true || infos[i]?.test === true);
  const quiet = matches.map((m, i) => m.quiet === true || infos[i]?.quiet === true);
  const silent = matches.map((_, i) => quiet[i] || inTest[i]);
  const skipped = await excepted(input, now);

  const built = matches.map((match, i): (Insertable<DetectionEventsTable> & SourceColumns & { id: string; log_id: string }) | null => {
    const source = sourceOfMatch(match);
    const rule = infos[i];
    if (!rule || skipped.has(i)) return null;
    const log = logs[match.logIndex];
    const seen = input.entities(match);
    // Grouped by user, the key holds the detector too: no address joins two users and no
    // campaign (made of addresses) takes it.
    const user = rule.perUser ? seen.all.find((e) => e.type === 'user') : undefined;
    const primary = match.groupBy?.entity ?? user;
    const found = primary ? { primary, all: seen.all } : seen;
    const category = rule.category;
    const counts = category === 'security' && !quiet[i] && rule.opens;
    return {
      id: randomUUID(),
      time: now,
      log_time: timeOf(log.time),
      organization_id: organizationId,
      project_id: projectId,
      ...sourceColumns(source),
      log_id: UUID_RE.test(String(log.id)) ? log.id : NO_LOG_ID,
      severity: severityOf(match.ruleLevel),
      rule_title: textOf(match.ruleTitle),
      rule_description: rule.description,
      mitre_tactics: tacticKeys(rule.mitre_tactics ?? match.mitreTactics ?? null),
      mitre_techniques: rule.mitre_techniques ?? match.mitreTechniques ?? null,
      service: textOf(log.service || 'unknown').slice(0, 100),
      log_level: textOf(log.level || 'info').slice(0, 20),
      log_message: textOf(log.message),
      trace_id: log.trace_id ? textOf(log.trace_id) : null,
      matched_fields: match.matchedFields ? cleanJson(match.matchedFields) : null,
      category,
      ...entityColumns(found),
      grouping_state: counts ? 'pending' : 'apart',
      grouping_key: counts ? (match.groupBy?.key ?? groupingKey(found.primary, rule.id)) : null,
    };
  });

  const rows = built.map((row, i) => (inTest[i] ? null : row));
  const tests = built.flatMap((row, i) => {
    if (!row || !inTest[i]) return [];
    const { grouping_state: _never, ...columns } = row;
    return [columns];
  });
  const ids = rows.map((r) => r?.id ?? null);
  const testIds = built.map((row, i) => (inTest[i] ? (row?.id ?? null) : null));
  const fresh = rows.filter((r) => r !== null);
  if (fresh.length === 0 && tests.length === 0) return { ids, testIds, silent };

  await db.transaction().execute(async (trx) => {
    let missing = fresh;
    if (input.job) {
      await lockNames(trx, [`siem:job:${input.job.id}`]);
      const logIds = [...new Set(fresh.map((r) => r.log_id))].filter((id) => id !== NO_LOG_ID);
      const stored = await trx
        .selectFrom('detection_events')
        .select(['id', 'log_id', ...SOURCE_COLUMNS, 'category', 'grouping_key', 'incident_id'])
        .where('organization_id', '=', organizationId)
        .where('grouping_state', 'is not', null)
        .where('log_id', '=', sql<string>`ANY(${logIds}::uuid[])`)
        .where('time', '>=', new Date(input.job.queuedAt.getTime() - CLOCK_SKEW_MS))
        .execute();
      if (stored.length > 0) {
        const known = new Map(stored.map((r) => [nameOf(r), r]));
        rows.forEach((row, i) => {
          const before = row && known.get(nameOf(row));
          if (!before) return;
          ids[i] = before.id;
          // Quiet or muted when it was stored: it stays so, also if the period ended since.
          // A detector that opens nothing has no key either, and still tells its channels.
          const opens = sources.get(sourceIdOf(before))?.opens !== false;
          if (opens && before.category === 'security' && before.grouping_key === null && before.incident_id === null) {
            silent[i] = true;
          }
        });
        missing = fresh.filter((r) => !known.has(nameOf(r)));
      }
    }
    for (let i = 0; i < missing.length; i += INSERT_ROWS) {
      await trx.insertInto('detection_events').values(missing.slice(i, i + INSERT_ROWS)).execute();
    }
    if (tests.length > 0) await storeTests(trx, tests, input);
  });
  return { ids, testIds, silent };
}

/** One spelling for whatever the source writes ("initial_access", "Initial Access", TA0001). */
const tacticKeys = (tactics: string[] | null) =>
  tactics && [...new Set(tactics.map((raw) => normalizeTactic(raw) ?? raw))];

/** One match, for telling what an earlier run of the job already stored. */
const nameOf = (r: { log_id: string } & SourceColumns) => `${r.log_id}:${sourceIdOf(r)}`;

/** Rows of rules and detectors in test, without the ones an earlier run of the job stored. */
async function storeTests(
  trx: Trx,
  tests: (Insertable<TestDetectionsTable> & SourceColumns & { id: string; log_id: string })[],
  { organizationId, job }: RecordInput
): Promise<void> {
  let missing = tests;
  if (job) {
    const logIds = [...new Set(tests.map((r) => r.log_id))].filter((id) => id !== NO_LOG_ID);
    const stored = await trx
      .selectFrom('test_detections')
      .select(['log_id', ...SOURCE_COLUMNS])
      .where('organization_id', '=', organizationId)
      .where('log_id', '=', sql<string>`ANY(${logIds}::uuid[])`)
      .where('time', '>=', new Date(job.queuedAt.getTime() - CLOCK_SKEW_MS))
      .execute();
    const known = new Set(stored.map(nameOf));
    missing = tests.filter((r) => !known.has(nameOf(r)));
  }
  for (let i = 0; i < missing.length; i += INSERT_ROWS) {
    await trx.insertInto('test_detections').values(missing.slice(i, i + INSERT_ROWS)).execute();
  }
}
