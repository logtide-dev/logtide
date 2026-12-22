/**
 * What each synchronization did or proposes: the rules it adds, changes and
 * removes, and the errors, warnings and unsupported rules, kept so that they can
 * be read, filtered and downloaded later. Every query carries the organization id.
 */

import { sql } from 'kysely';
import type { SigmaSyncChange, SigmaSyncChangeDetail, SigmaSyncRun, SigmaSyncRunState } from '@logtide/shared';
import { db } from '../../database/index.js';
import { escapeLike } from './rule-management-service.js';
import type { SourceChange, SourceChangeKind } from './sources/diff.js';

/** Runs kept per source; older ones are removed with what they hold, unless they wait for a decision or hold one that still counts. */
export const KEPT_SYNC_RUNS = 30;
/** Text of the changes sent to the database at once. */
const INSERT_BYTES = 4 * 2 ** 20;
const INSERT_CHUNK = 500;
const EXPORT_MAX = 20_000;
const MESSAGE_MAX = 2000;
/** Kept of one run. */
const MAX_ENTRIES = 2000;

export type SyncEntryStatus = 'error' | 'warning' | 'unsupported';

export interface SyncEntry {
  status: SyncEntryStatus;
  rule: string;
  title?: string | null;
  sigmaRuleId?: string | null;
  message: string;
}

export interface SyncRunInput {
  organizationId: string;
  projectId?: string | null;
  commitHash: string;
  success: boolean;
  imported: number;
  failed: number;
  skipped: number;
  startedAt: Date;
  entries: SyncEntry[];
  /** Null = SigmaHQ. */
  repositoryId?: string | null;
  previousCommit?: string | null;
  state?: SigmaSyncRunState;
  changes?: SourceChange[];
  startedBy?: string | null;
}

export interface SyncEntryFilter {
  organizationId: string;
  runId: string;
  status?: SyncEntryStatus;
  search?: string;
}

export function countChanges(changes: Pick<SourceChange, 'kind'>[]) {
  const count = (...kinds: SourceChangeKind[]) => changes.filter((c) => kinds.includes(c.kind)).length;
  return { added: count('added'), changed: count('changed', 'moved'), removed: count('removed'), invalid: count('invalid') };
}

export async function saveSyncRun(input: SyncRunInput): Promise<string> {
  const { changes = [], repositoryId = null } = input;
  const run = await db
    .insertInto('sigma_sync_runs')
    .values({
      organization_id: input.organizationId,
      project_id: input.projectId ?? null,
      commit_hash: input.commitHash || null,
      success: input.success,
      imported: input.imported,
      failed: input.failed,
      skipped: input.skipped,
      unsupported: input.entries.filter((e) => e.status === 'unsupported').length,
      repository_id: repositoryId,
      previous_commit: input.previousCommit ?? null,
      state: input.state ?? 'applied',
      ...countChanges(changes),
      started_by: input.startedBy ?? null,
      started_at: input.startedAt,
      finished_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  await saveEntries(input.organizationId, run.id, input.entries);
  await saveChanges(input.organizationId, run.id, changes);

  const old = await db
    .selectFrom('sigma_sync_runs')
    .select('id')
    .where('organization_id', '=', input.organizationId)
    .where('repository_id', repositoryId ? '=' : 'is', repositoryId)
    .where('state', '!=', 'waiting')
    .where(sql<boolean>`NOT (${stillCounts(input.organizationId)})`)
    .orderBy('started_at', 'desc')
    .offset(KEPT_SYNC_RUNS)
    .execute();
  if (old.length > 0) {
    await db
      .deleteFrom('sigma_sync_runs')
      .where('organization_id', '=', input.organizationId)
      .where('id', 'in', old.map((r) => r.id))
      .execute();
  }
  return run.id;
}

/**
 * A dismissed run is the answer to a question that would be asked again without
 * it, as long as the source has not given one of its rules anew and nobody has
 * dismissed something more recent about that rule.
 */
function stillCounts(organizationId: string) {
  return sql`state = 'dismissed' AND EXISTS (
    SELECT 1 FROM sigma_sync_changes c
    JOIN sigma_rules r ON r.id = c.sigma_rule_id AND r.organization_id = ${organizationId}
    WHERE c.run_id = sigma_sync_runs.id AND c.organization_id = ${organizationId}
      AND r.source_removed_at IS NULL
      AND (r.last_synced_at IS NULL OR r.last_synced_at < sigma_sync_runs.decided_at)
      AND NOT EXISTS (
        SELECT 1 FROM sigma_sync_changes later
        JOIN sigma_sync_runs run ON run.id = later.run_id AND run.organization_id = ${organizationId}
        WHERE later.sigma_rule_id = c.sigma_rule_id AND later.organization_id = ${organizationId}
          AND run.state = 'dismissed' AND run.decided_at > sigma_sync_runs.decided_at
      )
  )`;
}

export async function saveEntries(organizationId: string, runId: string, all: SyncEntry[]): Promise<void> {
  const more = all.length - MAX_ENTRIES;
  const entries: SyncEntry[] = more > 0
    ? [...all.slice(0, MAX_ENTRIES), { status: 'warning', rule: 'SYNC_PROCESS', message: `And ${more} more like these` }]
    : all;
  for (let i = 0; i < entries.length; i += INSERT_CHUNK) {
    await db
      .insertInto('sigma_sync_entries')
      .values(
        entries.slice(i, i + INSERT_CHUNK).map((e) => ({
          run_id: runId,
          organization_id: organizationId,
          status: e.status,
          rule: e.rule,
          title: e.title ?? null,
          sigma_rule_id: e.sigmaRuleId ?? null,
          message: e.message.slice(0, MESSAGE_MAX),
        }))
      )
      .execute();
  }
}

async function saveChanges(organizationId: string, runId: string, changes: SourceChange[]): Promise<void> {
  let batch: SourceChange[] = [];
  let bytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await db
      .insertInto('sigma_sync_changes')
      .values(
        batch.map((c) => ({
          run_id: runId,
          organization_id: organizationId,
          kind: c.kind,
          path: c.path,
          previous_path: c.previousPath,
          position: c.position,
          sigma_id: c.sigmaId,
          title: c.title,
          sigma_rule_id: c.ruleId,
          before_yaml: c.beforeYaml,
          after_yaml: c.afterYaml,
          message: c.message?.slice(0, MESSAGE_MAX) ?? null,
        }))
      )
      .execute();
    batch = [];
    bytes = 0;
  };
  for (const change of changes) {
    batch.push(change);
    bytes += (change.beforeYaml?.length ?? 0) + (change.afterYaml?.length ?? 0);
    if (batch.length >= INSERT_CHUNK || bytes >= INSERT_BYTES) await flush();
  }
  await flush();
}

/** Newest first. `source`: a repository id, 'sigmahq', or nothing for all of them. */
export async function listSyncRuns(organizationId: string, source?: string): Promise<SigmaSyncRun[]> {
  let query = db.selectFrom('sigma_sync_runs').selectAll().where('organization_id', '=', organizationId);
  if (source === 'sigmahq') query = query.where('repository_id', 'is', null);
  else if (source) query = query.where('repository_id', '=', source);
  const rows = await query.orderBy('started_at', 'desc').limit(source ? KEPT_SYNC_RUNS : 100).execute();
  return rows.map((r) => ({
    id: r.id,
    repositoryId: r.repository_id,
    projectId: r.project_id,
    commitHash: r.commit_hash,
    previousCommit: r.previous_commit,
    state: r.state,
    applying: r.state === 'waiting' && r.decided_at !== null,
    success: r.success,
    imported: r.imported,
    failed: r.failed,
    skipped: r.skipped,
    unsupported: r.unsupported,
    added: r.added,
    changed: r.changed,
    removed: r.removed,
    invalid: r.invalid,
    startedBy: r.started_by,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
    startedAt: new Date(r.started_at).toISOString(),
    finishedAt: new Date(r.finished_at).toISOString(),
  }));
}

export interface SyncChangeFilter {
  organizationId: string;
  runId: string;
  kind?: SourceChangeKind;
  search?: string;
}

const CHANGE_COLUMNS = ['id', 'kind', 'path', 'previous_path', 'position', 'sigma_id', 'title', 'sigma_rule_id', 'message'] as const;

function changeQuery(filter: SyncChangeFilter) {
  let query = db
    .selectFrom('sigma_sync_changes')
    .where('organization_id', '=', filter.organizationId)
    .where('run_id', '=', filter.runId);
  if (filter.kind) query = query.where('kind', '=', filter.kind);
  const search = filter.search?.trim();
  if (search) {
    const pattern = `%${escapeLike(search)}%`;
    query = query.where((eb) => eb.or([eb('path', 'ilike', pattern), eb('title', 'ilike', pattern)]));
  }
  return query;
}

type ChangeRow = {
  id: string; kind: SourceChangeKind; path: string; previous_path: string | null; position: number;
  sigma_id: string | null; title: string | null; sigma_rule_id: string | null; message: string | null;
};

const toChange = (row: ChangeRow): SigmaSyncChange => ({
  id: String(row.id),
  kind: row.kind,
  path: row.path,
  previousPath: row.previous_path,
  position: row.position,
  sigmaId: row.sigma_id,
  title: row.title,
  ruleId: row.sigma_rule_id,
  message: row.message,
});

export async function listSyncChanges(
  filter: SyncChangeFilter & { limit: number; offset: number }
): Promise<{ changes: SigmaSyncChange[]; total: number }> {
  const [rows, count] = await Promise.all([
    changeQuery(filter).select(CHANGE_COLUMNS).orderBy('id').limit(filter.limit).offset(filter.offset).execute(),
    changeQuery(filter).select((eb) => eb.fn.countAll().as('count')).executeTakeFirst(),
  ]);
  return { changes: rows.map(toChange), total: Number(count?.count ?? 0) };
}

/** One change with its text before and after. */
export async function getSyncChange(
  filter: { organizationId: string; runId: string; changeId: string }
): Promise<SigmaSyncChangeDetail | null> {
  const row = await changeQuery(filter)
    .select([...CHANGE_COLUMNS, 'before_yaml', 'after_yaml'])
    .where('id', '=', filter.changeId)
    .executeTakeFirst();
  return row ? { ...toChange(row), beforeYaml: row.before_yaml, afterYaml: row.after_yaml } : null;
}

function entryQuery(filter: SyncEntryFilter) {
  let query = db
    .selectFrom('sigma_sync_entries')
    .where('organization_id', '=', filter.organizationId)
    .where('run_id', '=', filter.runId);
  if (filter.status) query = query.where('status', '=', filter.status);
  const search = filter.search?.trim();
  if (search) {
    const pattern = `%${escapeLike(search)}%`;
    query = query.where((eb) =>
      eb.or([eb('rule', 'ilike', pattern), eb('title', 'ilike', pattern), eb('message', 'ilike', pattern)])
    );
  }
  return query;
}

export async function listSyncEntries(filter: SyncEntryFilter & { limit: number; offset: number }) {
  const [rows, count] = await Promise.all([
    entryQuery(filter)
      .select(['status', 'rule', 'title', 'sigma_rule_id', 'message'])
      .orderBy('id')
      .limit(filter.limit)
      .offset(filter.offset)
      .execute(),
    entryQuery(filter)
      .select((eb) => eb.fn.countAll().as('count'))
      .executeTakeFirst(),
  ]);
  return {
    entries: rows.map((r) => ({
      status: r.status,
      rule: r.rule,
      title: r.title,
      sigmaRuleId: r.sigma_rule_id,
      message: r.message,
    })),
    total: Number(count?.count ?? 0),
  };
}

/** A CSV cell; text a spreadsheet would run as a formula is quoted out of it. */
export function csvCell(value: string | null | undefined): string {
  const text = value ?? '';
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function syncEntriesCsv(filter: SyncEntryFilter): Promise<string> {
  const { entries } = await listSyncEntries({ ...filter, limit: EXPORT_MAX, offset: 0 });
  const lines = entries.map((e) => [e.status, e.rule, e.title, e.message].map(csvCell).join(','));
  return ['status,rule,title,message', ...lines].join('\r\n') + '\r\n';
}
