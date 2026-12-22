import { sql, type Kysely } from 'kysely';
import type { IReservoir } from '@logtide/reservoir';
import { db as defaultDb } from '../../database/connection.js';
import { reservoir as defaultReservoir } from '../../database/reservoir.js';
import { writeCompressed } from '../../database/compressed-writes.js';
import type { Database } from '../../database/types.js';
import { auditLogService } from '../audit-log/service.js';
import { sourceMapsService } from '../sourcemaps/index.js';

/**
 * Hard delete of projects and organizations: the data a cascade on their rows
 * does not reach, on every storage engine, then the rows.
 *
 * Not reached by a cascade: logs, spans and metrics (no cascade from projects
 * since migration 051, no foreign key at all on ClickHouse and MongoDB), with
 * their exemplars and trace summaries (reservoir.purgeProject), the tables
 * without a foreign key (audit_log, alert_history, monitor_results,
 * log_identifiers, metering_events, webhook_deliveries), the continuous
 * aggregates, and the source map files. detection_events cascades, but on
 * compressed chunks the cascade can go over the decompression limit, so it is
 * deleted here first.
 *
 * Every step deletes what is still there, so a purge cut short (restart,
 * error) goes on where it stopped at the next run.
 */

export interface PurgeDeps {
  db?: Kysely<Database>;
  reservoir?: Pick<IReservoir, 'purgeProject'>;
}

/** Audit entries of a deleted organization that outlive it: the record of its deletion. */
const KEPT_AUDIT_ACTIONS = ['org.deleted', 'org.purged'];

// Statements below act on compressed chunks: every matching row, whatever
// the decompression limit (a purge is never meant to stop half way).
const LIFT_DECOMPRESSION_LIMIT = sql`SELECT set_config('timescaledb.max_tuples_decompressed_per_dml_transaction', '0', true)`;

/** Materialization tables of the continuous aggregates that have `column` (cached per process). */
const aggregateTables = new Map<string, Promise<string[]>>();

function materializations(db: Kysely<Database>, column: 'project_id' | 'organization_id'): Promise<string[]> {
  let tables = aggregateTables.get(column);
  if (!tables) {
    tables = sql<{ name: string }>`
      SELECT format('%I.%I', ca.materialization_hypertable_schema, ca.materialization_hypertable_name) AS name
      FROM timescaledb_information.continuous_aggregates ca
      JOIN information_schema.columns c
        ON c.table_schema = ca.materialization_hypertable_schema
       AND c.table_name = ca.materialization_hypertable_name
       AND c.column_name = ${column}
      ORDER BY 1
    `
      .execute(db)
      .then((r) => r.rows.map((row) => row.name));
    tables.catch(() => aggregateTables.delete(column));
    aggregateTables.set(column, tables);
  }
  return tables;
}

/**
 * Rows of the continuous aggregates (log, span, metric, detection and uptime
 * stats) for a project or an organization. Deleting from the raw tables does
 * not remove buckets that are already materialized.
 */
async function deleteAggregates(
  db: Kysely<Database>,
  column: 'project_id' | 'organization_id',
  id: string,
): Promise<void> {
  for (const table of await materializations(db, column)) {
    await sql`DELETE FROM ${sql.raw(table)} WHERE ${sql.ref(column)} = ${id}`.execute(db);
  }
}

/**
 * Everything of one project, then its row (the cascade takes the rest:
 * API keys, alert rules, monitors, traces...). Returns the number of records
 * the reservoir reported (0 on ClickHouse, whose deletes are asynchronous).
 */
export async function hardDeleteProject(projectId: string, deps: PurgeDeps = {}): Promise<number> {
  const db = deps.db ?? defaultDb;
  const reservoir = deps.reservoir ?? defaultReservoir;

  const purged = await reservoir.purgeProject(projectId);

  const releases = await db
    .selectFrom('sourcemaps')
    .select('release')
    .distinct()
    .where('project_id', '=', projectId)
    .execute();
  for (const { release } of releases) {
    // Files first: the rows are what the next run goes by after a crash.
    await sourceMapsService.deleteMaps(projectId, release, undefined, { filesFirst: true });
  }

  const rules = (await db.selectFrom('alert_rules').select('id').where('project_id', '=', projectId).execute()).map(
    (r) => r.id,
  );
  const monitors = (await db.selectFrom('monitors').select('id').where('project_id', '=', projectId).execute()).map(
    (m) => m.id,
  );
  // By the segment column of each table where there is one (alert_history by
  // rule, monitor_results by monitor, log_identifiers by project), so whole
  // compressed batches go without being decompressed.
  await writeCompressed(db, async (trx) => {
    await LIFT_DECOMPRESSION_LIMIT.execute(trx);
    await sql`DELETE FROM log_identifiers WHERE project_id = ${projectId}`.execute(trx);
    await sql`DELETE FROM detection_events WHERE project_id = ${projectId}`.execute(trx);
    // Its incidents can hold detections of living projects, put there by hand:
    // those are grouped again instead of pointing at an incident that is gone.
    await sql`
      UPDATE detection_events SET incident_id = NULL,
        grouping_state = CASE WHEN grouping_state IS NULL THEN NULL WHEN grouping_key IS NULL THEN 'apart' ELSE 'pending' END
      WHERE incident_id IN (SELECT id FROM incidents WHERE project_id = ${projectId})`.execute(trx);
    await sql`DELETE FROM incidents WHERE project_id = ${projectId}`.execute(trx);
    await sql`DELETE FROM test_detections WHERE project_id = ${projectId}`.execute(trx);
    if (rules.length > 0) await sql`DELETE FROM alert_history WHERE rule_id = ANY(${rules}::uuid[])`.execute(trx);
    if (monitors.length > 0) {
      await sql`DELETE FROM monitor_results WHERE monitor_id = ANY(${monitors}::uuid[])`.execute(trx);
    }
  });
  await deleteAggregates(db, 'project_id', projectId);

  // tenant-scope-ok: system purge of one project whose data is gone above
  await db.deleteFrom('projects').where('id', '=', projectId).execute();
  return purged.deleted;
}

export interface OrganizationPurgeResult {
  organizationId: string;
  name: string;
  projects: number;
  reservoirRecordsDeleted: number;
}

/**
 * Purges one deleted organization (deleted_at set): its data on every
 * engine, its projects, then its row. Returns null when there is no deleted
 * organization with this id (never deleted, or already purged).
 */
export async function purgeOrganization(
  organizationId: string,
  deps: PurgeDeps = {},
): Promise<OrganizationPurgeResult | null> {
  const db = deps.db ?? defaultDb;
  const org = await db
    .selectFrom('organizations')
    .select(['id', 'name', 'deleted_at'])
    .where('id', '=', organizationId)
    .where('deleted_at', 'is not', null)
    .executeTakeFirst();
  if (!org || !org.deleted_at) return null;
  const deletedAt = new Date(org.deleted_at as unknown as string | Date);

  // Organization-wide rows first: by organization (the segment column of
  // detection_events and audit_log), before the projects take them one by one.
  const rules = (
    await db.selectFrom('alert_rules').select('id').where('organization_id', '=', organizationId).execute()
  ).map((r) => r.id);
  const monitors = (
    await db.selectFrom('monitors').select('id').where('organization_id', '=', organizationId).execute()
  ).map((m) => m.id);
  await writeCompressed(db, async (trx) => {
    await LIFT_DECOMPRESSION_LIMIT.execute(trx);
    await sql`DELETE FROM detection_events WHERE organization_id = ${organizationId}`.execute(trx);
    await sql`DELETE FROM test_detections WHERE organization_id = ${organizationId}`.execute(trx);
    // Up to the deletion as a value, so whole compressed batches go; after
    // it, only the recent rows are read to keep the record of the deletion.
    await sql`DELETE FROM audit_log WHERE organization_id = ${organizationId} AND time < ${deletedAt}`.execute(trx);
    await sql`
      DELETE FROM audit_log
      WHERE organization_id = ${organizationId} AND time >= ${deletedAt}
        AND action <> ALL(${KEPT_AUDIT_ACTIONS}::text[])
    `.execute(trx);
    if (rules.length > 0) await sql`DELETE FROM alert_history WHERE rule_id = ANY(${rules}::uuid[])`.execute(trx);
    if (monitors.length > 0) {
      await sql`DELETE FROM monitor_results WHERE monitor_id = ANY(${monitors}::uuid[])`.execute(trx);
    }
  });
  await sql`DELETE FROM metering_events WHERE organization_id = ${organizationId}`.execute(db);
  await sql`DELETE FROM webhook_deliveries WHERE organization_id = ${organizationId}`.execute(db);
  await deleteAggregates(db, 'organization_id', organizationId);

  const projects = await db
    .selectFrom('projects')
    .select('id')
    .where('organization_id', '=', organizationId)
    .orderBy('id')
    .execute();
  let reservoirRecordsDeleted = 0;
  for (const project of projects) {
    reservoirRecordsDeleted += await hardDeleteProject(project.id, deps);
  }

  // The cascade takes what is left (members' settings, rules, channels...).
  // Two purges racing both get here: only the one that removed the row
  // records it.
  const removed = await db
    .deleteFrom('organizations')
    .where('id', '=', organizationId)
    .where('deleted_at', 'is not', null)
    .executeTakeFirst();
  if (Number(removed.numDeletedRows ?? 0) === 0) return null;

  await auditLogService.record({
    action: 'org.purged',
    target: { type: 'organization', id: organizationId },
    organizationId,
    actor: { type: 'system', id: null, label: 'cron:organization-purge' },
    metadata: { name: org.name, projects: projects.length, reservoirRecordsDeleted },
  });

  return { organizationId, name: org.name, projects: projects.length, reservoirRecordsDeleted };
}

/**
 * Purges the organizations deleted before `deletedBefore` (the worker leaves
 * a few minutes for the writes already accepted to land). One failure does
 * not stop the others; it is tried again at the next run.
 */
export async function purgeDeletedOrganizations(
  deletedBefore: Date,
  deps: PurgeDeps & { only?: string[] } = {},
): Promise<{ purged: OrganizationPurgeResult[]; failed: Array<{ organizationId: string; error: string }> }> {
  const db = deps.db ?? defaultDb;
  let query = db
    .selectFrom('organizations')
    .select('id')
    .where('deleted_at', 'is not', null)
    .where('deleted_at', '<', deletedBefore);
  // Tests running side by side on one database each purge their own.
  if (deps.only) query = query.where('id', 'in', deps.only.length > 0 ? deps.only : ['00000000-0000-0000-0000-000000000000']);
  const orgs = await query.orderBy('deleted_at').execute();

  const purged: OrganizationPurgeResult[] = [];
  const failed: Array<{ organizationId: string; error: string }> = [];
  for (const { id } of orgs) {
    try {
      const result = await purgeOrganization(id, deps);
      if (result) purged.push(result);
    } catch (err) {
      failed.push({ organizationId: id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { purged, failed };
}
