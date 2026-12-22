import { describe, it, expect } from 'vitest';
import { sql } from 'kysely';
import { db } from '../../database/index.js';
import { createTestContext } from '../helpers/factories.js';

// UTC days come from the daily aggregates, days of a zone from the hourly ones:
// a late point has to reach both.
describe('late points in the hourly aggregates', () => {
  const job = async (view: string) =>
    (
      await sql<{ job_id: number; start_offset: string }>`
        SELECT j.job_id, j.config->>'start_offset' AS start_offset
        FROM timescaledb_information.jobs j
        JOIN timescaledb_information.continuous_aggregates c
          ON j.hypertable_name IN (c.view_name, c.materialization_hypertable_name)
        WHERE c.view_name = ${view} AND j.proc_name = 'policy_refresh_continuous_aggregate'
      `.execute(db)
    ).rows[0];

  it.each([
    ['metrics_hourly_stats', '3 days'],
    ['spans_hourly_stats', '3 days'],
    ['metrics_daily_stats', '4 days'],
    ['spans_daily_stats', '4 days'],
  ])('refreshes %s back %s', async (view, offset) => {
    expect((await job(view))?.start_offset).toBe(offset);
  });

  it('counts a metric point that arrives 5 hours late', async () => {
    const ctx = await createTestContext();
    const name = `late.${Date.now()}`;
    const at = new Date(Date.now() - 5 * 3600_000);
    const point = (value: number) => sql`
      INSERT INTO metrics (time, organization_id, project_id, metric_name, metric_type, value, service_name)
      VALUES (${at}, ${ctx.organization.id}, ${ctx.project.id}, ${name}, 'gauge', ${value}, 'api')
    `.execute(db);

    await point(1);
    // The hour is materialized before the second point comes.
    await sql`CALL refresh_continuous_aggregate('metrics_hourly_stats', NULL, NOW() - INTERVAL '10 minutes')`.execute(db);
    await point(2);
    await sql`CALL run_job(${sql.lit((await job('metrics_hourly_stats')).job_id)})`.execute(db);

    const rows = await sql<{ total: number }>`
      SELECT SUM(sum_value)::float8 AS total FROM metrics_hourly_stats
      WHERE project_id = ${ctx.project.id} AND metric_name = ${name}
    `.execute(db);
    expect(rows.rows[0].total).toBe(3);
  });
});
