import { sql, type Kysely } from 'kysely';
import type { Database } from './types.js';

/**
 * Runs DELETE and UPDATE statements on a hypertable with compressed chunks
 * (logs, spans, metrics, metric_exemplars, audit_log, detection_events,
 * alert_history, log_identifiers, monitor_results) in a transaction of their
 * own, so that they act on every matching row.
 *
 * TimescaleDB moves the matching rows out of a compressed chunk while the
 * statement runs, and a bitmap scan does not see them: the statement acts only
 * on the rows that were not compressed and reports success (with RETURNING, the
 * next one fails with "attempted to delete invisible tuple"). The planner picks
 * such a scan once a compressed chunk has late rows and statistics. Index and
 * sequential scans do see them (2.23.1 and 2.29.2). They are turned on too: on a
 * server that has them off every scan costs the same penalty and the planner can
 * still pick the bitmap one. The settings are local to the transaction, so reads
 * elsewhere keep their bitmap scans.
 *
 * `executor` is the pool, not a transaction (Kysely cannot nest them).
 */
export async function writeCompressed<T>(
  executor: Kysely<Database>,
  statements: (trx: Kysely<Database>) => Promise<T>
): Promise<T> {
  return executor.transaction().execute(async (trx) => {
    await sql`SELECT set_config('enable_bitmapscan', 'off', true), set_config('enable_seqscan', 'on', true), set_config('enable_indexscan', 'on', true)`.execute(trx);
    return statements(trx);
  });
}
