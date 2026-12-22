import { randomUUID } from 'node:crypto';
import { sql, type Insertable } from 'kysely';
import { cleanJson } from '@logtide/reservoir';
import { SEVERITIES, type PackCategory, type Severity } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import type { DetectionEventsTable } from '../../../database/types.js';
import { storableText } from '../../log-pipeline/field-values.js';
import type { LogEntry } from '../../sigma/detection-engine.js';
import { partitionMatches } from '../../sigma/exceptions.js';
import { sigmaExceptionsService } from '../../sigma/exceptions-service.js';
import { SOURCE_COLUMNS, sourceColumns, sourceId, sourceIdOf, type DetectionSource } from '../detection-source.js';
import { entitiesOf, type DetectionEntity } from './entity.js';
import { groupingKey } from './key.js';
import { lockNames } from './store.js';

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
};

export interface RecordInput {
  organizationId: string;
  projectId: string | null;
  logs: LogEntry[];
  matches: RecordedMatch[];
  entities: (logIndex: number) => ReturnType<typeof entitiesOf>;
  /** Of the queue job, to store nothing twice when it runs again. */
  job?: { id: string; queuedAt: Date };
}

export interface RecordOutcome {
  /** Detection id per match; null when the source no longer exists, is off, or an exception took the match. */
  ids: (string | null)[];
  /** Source ids in their quiet period, or detectors in test: they open nothing and notify nobody. */
  quietRules: Set<string>;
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
      .select(['id', 'description', 'mitre_tactics', 'mitre_techniques', 'category', 'quiet_until'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', any(ruleIds))
      .execute();
    for (const rule of rules) {
      found.set(rule.id, {
        ...rule,
        category: rule.category ?? 'security',
        quiet: !!rule.quiet_until && new Date(rule.quiet_until) > now,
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
        quiet: detector.state === 'test',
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
    for (const rule of rules) found.set(rule.id, { ...rule, category: 'security', quiet: false, opens: true });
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
    'source' in match && match.source.kind !== 'sigma' ? [{ source: match.source, logIndex: match.logIndex, position }] : []
  );
  if (others.length === 0) return new Set();
  try {
    const ids = [...new Set(others.map((m) => sourceId(m.source)))];
    const active = await sigmaExceptionsService.loadActiveForRules(input.organizationId, ids, now);
    if (active.size === 0) return new Set();
    const { kept, suppressed } = partitionMatches(others, input.logs, active, now, (i) => input.entities(i).all);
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
 * `apart` for good otherwise. Throws when they cannot be stored.
 */
export async function recordDetections(input: RecordInput): Promise<RecordOutcome> {
  const { organizationId, projectId, logs, matches } = input;
  const now = new Date();
  const sources = await loadSources(organizationId, matches.map(sourceOfMatch), now);
  const quietRules = new Set([...sources.values()].filter((s) => s.quiet).map((s) => s.id));
  const skipped = await excepted(input, now);

  const rows = matches.map((match, position): (Insertable<DetectionEventsTable> & { id: string }) | null => {
    const source = sourceOfMatch(match);
    const rule = sources.get(sourceId(source));
    if (!rule || skipped.has(position)) return null;
    const log = logs[match.logIndex];
    const found = input.entities(match.logIndex);
    const category = rule.category;
    const counts = category === 'security' && !rule.quiet && rule.opens;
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
      mitre_tactics: rule.mitre_tactics ?? match.mitreTactics ?? null,
      mitre_techniques: rule.mitre_techniques ?? match.mitreTechniques ?? null,
      service: textOf(log.service || 'unknown').slice(0, 100),
      log_level: textOf(log.level || 'info').slice(0, 20),
      log_message: textOf(log.message),
      trace_id: log.trace_id ? textOf(log.trace_id) : null,
      matched_fields: match.matchedFields ? cleanJson(match.matchedFields) : null,
      category,
      ...entityColumns(found),
      grouping_state: counts ? 'pending' : 'apart',
      grouping_key: counts ? groupingKey(found.primary, rule.id) : null,
    };
  });

  const ids = rows.map((r) => r?.id ?? null);
  const fresh = rows.filter((r) => r !== null);
  if (fresh.length === 0) return { ids, quietRules };

  await db.transaction().execute(async (trx) => {
    let missing = fresh;
    if (input.job) {
      await lockNames(trx, [`siem:job:${input.job.id}`]);
      const logIds = [...new Set(fresh.map((r) => r.log_id))].filter((id) => id !== NO_LOG_ID);
      const stored = await trx
        .selectFrom('detection_events')
        .select(['id', 'log_id', ...SOURCE_COLUMNS])
        .where('organization_id', '=', organizationId)
        .where('grouping_state', 'is not', null)
        .where('log_id', '=', sql<string>`ANY(${logIds}::uuid[])`)
        .where('time', '>=', new Date(input.job.queuedAt.getTime() - CLOCK_SKEW_MS))
        .execute();
      if (stored.length > 0) {
        const nameOf = (r: (typeof stored)[number] | NonNullable<(typeof rows)[number]>) =>
          `${r.log_id}:${sourceIdOf(r as Parameters<typeof sourceIdOf>[0])}`;
        const known = new Map(stored.map((r) => [nameOf(r), r.id]));
        rows.forEach((row, i) => {
          const id = row && known.get(nameOf(row));
          if (id) ids[i] = id;
        });
        missing = fresh.filter((r) => !known.has(nameOf(r)));
      }
    }
    for (let i = 0; i < missing.length; i += INSERT_ROWS) {
      await trx.insertInto('detection_events').values(missing.slice(i, i + INSERT_ROWS)).execute();
    }
  });
  return { ids, quietRules };
}
