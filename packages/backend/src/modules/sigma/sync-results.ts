/**
 * What each synchronization did, kept so that errors, warnings and unsupported
 * rules can be read, filtered and downloaded later. Every query carries the
 * organization id.
 */

import { db } from '../../database/index.js';
import { escapeLike } from './rule-management-service.js';

/** Runs kept per organization; older ones are removed with their entries. */
export const KEPT_SYNC_RUNS = 30;
const INSERT_CHUNK = 500;
const EXPORT_MAX = 20_000;
const MESSAGE_MAX = 2000;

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
}

export interface SyncEntryFilter {
  organizationId: string;
  runId: string;
  status?: SyncEntryStatus;
  search?: string;
}

export async function saveSyncRun(input: SyncRunInput): Promise<string> {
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
      started_at: input.startedAt,
      finished_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  for (let i = 0; i < input.entries.length; i += INSERT_CHUNK) {
    await db
      .insertInto('sigma_sync_entries')
      .values(
        input.entries.slice(i, i + INSERT_CHUNK).map((e) => ({
          run_id: run.id,
          organization_id: input.organizationId,
          status: e.status,
          rule: e.rule,
          title: e.title ?? null,
          sigma_rule_id: e.sigmaRuleId ?? null,
          message: e.message.slice(0, MESSAGE_MAX),
        }))
      )
      .execute();
  }

  const old = await db
    .selectFrom('sigma_sync_runs')
    .select('id')
    .where('organization_id', '=', input.organizationId)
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

export async function listSyncRuns(organizationId: string) {
  const rows = await db
    .selectFrom('sigma_sync_runs')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .orderBy('started_at', 'desc')
    .limit(KEPT_SYNC_RUNS)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    projectId: r.project_id,
    commitHash: r.commit_hash,
    success: r.success,
    imported: r.imported,
    failed: r.failed,
    skipped: r.skipped,
    unsupported: r.unsupported,
    startedAt: new Date(r.started_at).toISOString(),
    finishedAt: new Date(r.finished_at).toISOString(),
  }));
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
