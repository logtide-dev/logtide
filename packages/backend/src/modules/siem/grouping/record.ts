import { randomUUID } from 'node:crypto';
import { sql, type Insertable } from 'kysely';
import { SEVERITIES, type Severity } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import type { DetectionEventsTable } from '../../../database/types.js';
import type { LogEntry } from '../../sigma/detection-engine.js';
import { entitiesOf, type DetectionEntity } from './entity.js';
import { groupingKey } from './key.js';
import { lockNames } from './store.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** log_id is not nullable; a log without a usable id still gets its detections. */
const NO_LOG_ID = '00000000-0000-0000-0000-000000000000';
const INSERT_ROWS = 1_000;
/** Clocks of the backend and of the worker are not the same. */
const CLOCK_SKEW_MS = 5 * 60_000;

export interface RecordedMatch {
  logIndex: number;
  sigmaRuleId: string;
  ruleTitle: string;
  ruleLevel: string;
  mitreTactics?: string[];
  mitreTechniques?: string[];
  matchedFields?: Record<string, unknown>;
}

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
  /** Detection id per match; null when the rule no longer exists. */
  ids: (string | null)[];
  /** Rules in their quiet period: they open nothing and notify nobody. */
  quietRules: Set<string>;
}

/** PostgreSQL refuses NUL and lone surrogates, in text and in JSON. */
function storableText(value: unknown): string {
  return String(value ?? '').replaceAll('\u0000', '').toWellFormed();
}

export function storableJson(value: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!value) return null;
  const text = JSON.stringify(value, (_key, item) => (typeof item === 'string' ? storableText(item) : item));
  return JSON.parse(text) as Record<string, unknown>;
}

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

/**
 * Stores the detections of a batch, all or none, each with its entities and
 * its grouping state: `pending` when it can count towards an incident,
 * `apart` for good otherwise. Throws when they cannot be stored.
 */
export async function recordDetections(input: RecordInput): Promise<RecordOutcome> {
  const { organizationId, projectId, logs, matches } = input;
  const ruleIds = [...new Set(matches.map((m) => m.sigmaRuleId))];
  const rules = new Map(
    ruleIds.length === 0
      ? []
      : (
          await db
            .selectFrom('sigma_rules')
            .select(['id', 'description', 'mitre_tactics', 'mitre_techniques', 'category', 'quiet_until'])
            .where('organization_id', '=', organizationId)
            .where('id', '=', sql<string>`ANY(${ruleIds}::uuid[])`)
            .execute()
        ).map((r) => [r.id, r])
  );
  const now = new Date();
  const quietRules = new Set(
    [...rules.values()].filter((r) => r.quiet_until && new Date(r.quiet_until) > now).map((r) => r.id)
  );

  const rows = matches.map((match): (Insertable<DetectionEventsTable> & { id: string }) | null => {
    const rule = rules.get(match.sigmaRuleId);
    if (!rule) return null;
    const log = logs[match.logIndex];
    const found = input.entities(match.logIndex);
    const category = rule.category ?? 'security';
    const counts = category === 'security' && !quietRules.has(rule.id);
    return {
      id: randomUUID(),
      time: now,
      log_time: timeOf(log.time),
      organization_id: organizationId,
      project_id: projectId,
      sigma_rule_id: rule.id,
      log_id: UUID_RE.test(String(log.id)) ? log.id : NO_LOG_ID,
      severity: severityOf(match.ruleLevel),
      rule_title: storableText(match.ruleTitle),
      rule_description: rule.description,
      mitre_tactics: rule.mitre_tactics ?? match.mitreTactics ?? null,
      mitre_techniques: rule.mitre_techniques ?? match.mitreTechniques ?? null,
      service: storableText(log.service || 'unknown').slice(0, 100),
      log_level: storableText(log.level || 'info').slice(0, 20),
      log_message: storableText(log.message),
      trace_id: log.trace_id ? storableText(log.trace_id) : null,
      matched_fields: storableJson(match.matchedFields),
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
        .select(['id', 'log_id', 'sigma_rule_id'])
        .where('organization_id', '=', organizationId)
        .where('grouping_state', 'is not', null)
        .where('log_id', '=', sql<string>`ANY(${logIds}::uuid[])`)
        .where('time', '>=', new Date(input.job.queuedAt.getTime() - CLOCK_SKEW_MS))
        .execute();
      if (stored.length > 0) {
        const known = new Map(stored.map((r) => [`${r.log_id}:${r.sigma_rule_id}`, r.id]));
        rows.forEach((row, i) => {
          const id = row && known.get(`${row.log_id}:${row.sigma_rule_id}`);
          if (id) ids[i] = id;
        });
        missing = fresh.filter((r) => !known.has(`${r.log_id}:${r.sigma_rule_id}`));
      }
    }
    for (let i = 0; i < missing.length; i += INSERT_ROWS) {
      await trx.insertInto('detection_events').values(missing.slice(i, i + INSERT_ROWS)).execute();
    }
  });
  return { ids, quietRules };
}
