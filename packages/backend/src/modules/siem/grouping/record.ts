import { randomUUID } from 'node:crypto';
import { sql, type Insertable } from 'kysely';
import { cleanJson } from '@logtide/reservoir';
import { SEVERITIES, type Severity } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import type { DetectionEventsTable, TestDetectionsTable } from '../../../database/types.js';
import { storableText } from '../../log-pipeline/field-values.js';
import type { LogEntry } from '../../sigma/detection-engine.js';
import { entitiesOf, type DetectionEntity } from './entity.js';
import { groupingKey } from './key.js';
import { lockNames, type Trx } from './store.js';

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
  /** Found by a rule, a mapping or an alias in its quiet period. */
  quiet?: boolean;
  /** Found by a rule in test: stored apart, in test_detections. */
  test?: boolean;
}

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
  /** Detection id per match; null when the rule no longer exists or is in test. */
  ids: (string | null)[];
  /**
   * Per match: true when it opens nothing and notifies nobody, because it is
   * quiet or in test, or because an earlier run of the job stored it as such.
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

/**
 * Stores the detections of a batch, all or none, each with its entities and
 * its grouping state: `pending` when it can count towards an incident,
 * `apart` for good otherwise. Those of rules in test go to test_detections,
 * which nothing groups or counts. Throws when they cannot be stored.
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
            .select(['id', 'description', 'mitre_tactics', 'mitre_techniques', 'category', 'quiet_until', 'state'])
            .where('organization_id', '=', organizationId)
            .where('id', '=', sql<string>`ANY(${ruleIds}::uuid[])`)
            .execute()
        ).map((r) => [r.id, r])
  );
  const now = new Date();
  // The column too: the upgrade pass may have reached the rule after it was evaluated.
  const quietRules = new Set(
    [...rules.values()].filter((r) => r.quiet_until && new Date(r.quiet_until) > now).map((r) => r.id)
  );
  // Also a rule moved to test after it was evaluated.
  const inTest = matches.map((m) => m.test === true || rules.get(m.sigmaRuleId)?.state === 'test');
  const quiet = matches.map((m) => m.quiet === true || quietRules.has(m.sigmaRuleId));
  const silent = matches.map((_, i) => quiet[i] || inTest[i]);

  const built = matches.map((match, i): (Insertable<DetectionEventsTable> & { id: string }) | null => {
    const rule = rules.get(match.sigmaRuleId);
    if (!rule) return null;
    const log = logs[match.logIndex];
    const found = input.entities(match);
    const category = rule.category ?? 'security';
    const counts = category === 'security' && !quiet[i];
    return {
      id: randomUUID(),
      time: now,
      log_time: timeOf(log.time),
      organization_id: organizationId,
      project_id: projectId,
      sigma_rule_id: rule.id,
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

  const rows = built.map((row, i) => (inTest[i] ? null : row));
  const tests = built.filter((row, i) => row !== null && inTest[i]).map((row) => {
    const { grouping_state: _never, ...columns } = row!;
    return columns;
  });
  const ids = rows.map((r) => r?.id ?? null);
  const fresh = rows.filter((r) => r !== null);
  if (fresh.length === 0 && tests.length === 0) return { ids, silent };

  await db.transaction().execute(async (trx) => {
    let missing = fresh;
    if (input.job) {
      await lockNames(trx, [`siem:job:${input.job.id}`]);
      const logIds = [...new Set(fresh.map((r) => r.log_id))].filter((id) => id !== NO_LOG_ID);
      const stored = await trx
        .selectFrom('detection_events')
        .select(['id', 'log_id', 'sigma_rule_id', 'category', 'grouping_key', 'incident_id'])
        .where('organization_id', '=', organizationId)
        .where('grouping_state', 'is not', null)
        .where('log_id', '=', sql<string>`ANY(${logIds}::uuid[])`)
        .where('time', '>=', new Date(input.job.queuedAt.getTime() - CLOCK_SKEW_MS))
        .execute();
      if (stored.length > 0) {
        const known = new Map(stored.map((r) => [`${r.log_id}:${r.sigma_rule_id}`, r]));
        rows.forEach((row, i) => {
          const before = row && known.get(`${row.log_id}:${row.sigma_rule_id}`);
          if (!before) return;
          ids[i] = before.id;
          // Quiet or muted when it was stored: it stays so, also if the period ended since.
          if (before.category === 'security' && before.grouping_key === null && before.incident_id === null) silent[i] = true;
        });
        missing = fresh.filter((r) => !known.has(`${r.log_id}:${r.sigma_rule_id}`));
      }
    }
    for (let i = 0; i < missing.length; i += INSERT_ROWS) {
      await trx.insertInto('detection_events').values(missing.slice(i, i + INSERT_ROWS)).execute();
    }
    if (tests.length > 0) await storeTests(trx, tests, input);
  });
  return { ids, silent };
}

/** Rows of rules in test, without the ones an earlier run of the job stored. */
async function storeTests(
  trx: Trx,
  tests: (Insertable<TestDetectionsTable> & { id: string })[],
  { organizationId, job }: RecordInput
): Promise<void> {
  let missing = tests;
  if (job) {
    const logIds = [...new Set(tests.map((r) => r.log_id))].filter((id) => id !== NO_LOG_ID);
    const stored = await trx
      .selectFrom('test_detections')
      .select(['log_id', 'sigma_rule_id'])
      .where('organization_id', '=', organizationId)
      .where('log_id', '=', sql<string>`ANY(${logIds}::uuid[])`)
      .where('time', '>=', new Date(job.queuedAt.getTime() - CLOCK_SKEW_MS))
      .execute();
    const known = new Set(stored.map((r) => `${r.log_id}:${r.sigma_rule_id}`));
    missing = tests.filter((r) => !known.has(`${r.log_id}:${r.sigma_rule_id}`));
  }
  for (let i = 0; i < missing.length; i += INSERT_ROWS) {
    await trx.insertInto('test_detections').values(missing.slice(i, i + INSERT_ROWS)).execute();
  }
}
