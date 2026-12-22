import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { sql } from 'kysely';
import type pg from 'pg';
import { db, pool } from '../../database/index.js';
import { createTestUser } from '../helpers/factories.js';

// The statements of the backend that write to compressed hypertables, on a
// compressed chunk that also holds late (uncompressed) rows, after ANALYZE.
// Index scans are off for every connection of the pool, so the planner
// chooses between a sequential and a bitmap scan and takes the bitmap one,
// as it does by itself on bigger tables: without writeCompressed each
// statement acts only on the late rows.

vi.mock('../../queue/connection.js', () => ({
  createQueue: vi.fn(() => ({ add: vi.fn().mockResolvedValue({ id: 'job-id' }), close: vi.fn() })),
  createWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn() })),
  getConnection: () => null,
}));

import { retentionService } from '../../modules/retention/service.js';
import { addDetections } from '../../modules/siem/incident-actions.js';
import { alertsService } from '../../modules/alerts/index.js';
import { pipelineService } from '../../modules/log-pipeline/service.js';
import { processLogPipeline, type LogPipelineJobData } from '../../queue/jobs/log-pipeline.js';
import type { Job } from 'bullmq';

const ORGS = 12;
const OLD = 1500;
const LATE = 60;
const NGINX = '10.0.0.1 - - [01/Jan/2024:00:00:00 +0000] "GET /api HTTP/1.1" 200 512 "-" "-"';

interface Tenant {
  org: string;
  project: string;
  sigmaRule: string;
  alertRule: string;
  incident: string;
}

const noIndexScan = 'SET enable_indexscan = off';
const onConnect = (client: pg.PoolClient) => {
  client.query(noIndexScan).catch(() => undefined);
};

/** Every connection of the pool, present and future, plans without index scans. */
async function forEachPoolClient(statement: string) {
  const clients = await Promise.all(Array.from({ length: pool.options.max ?? 5 }, () => pool.connect()));
  try {
    for (const c of clients) await c.query(statement);
  } finally {
    for (const c of clients) c.release();
  }
}

async function tenants(): Promise<Tenant[]> {
  const owner = await createTestUser({ email: `bitmap-${Date.now()}@example.com` });
  const out: Tenant[] = [];
  for (let i = 0; i < ORGS; i++) {
    const { rows } = await sql<Tenant>`
      WITH o AS (INSERT INTO organizations (name, slug, owner_id) VALUES (${`bitmap ${i}`}, ${`bitmap-${i}-${Date.now()}`}, ${owner.id}) RETURNING id),
      p AS (INSERT INTO projects (organization_id, user_id, name, slug) SELECT id, ${owner.id}, 'p', 'p' FROM o RETURNING id, organization_id),
      s AS (INSERT INTO sigma_rules (organization_id, project_id, title) SELECT organization_id, id, 'rule' FROM p RETURNING id),
      a AS (INSERT INTO alert_rules (organization_id, project_id, name, level, threshold, time_window)
            SELECT organization_id, id, 'alert', ARRAY['error'], 1, 5 FROM p RETURNING id),
      n AS (INSERT INTO incidents (organization_id, title, severity) SELECT id, 'incident', 'high' FROM o RETURNING id)
      SELECT p.organization_id AS org, p.id AS project, s.id AS "sigmaRule", a.id AS "alertRule", n.id AS incident FROM p, s, a, n
    `.execute(db);
    out.push(rows[0]);
  }
  return out;
}

type Table = 'audit_log' | 'detection_events' | 'alert_history' | 'logs';

async function insertRows(table: Table, t: Tenant, at: Date, n: number, stepSeconds: number, label: string) {
  const time = sql`${at}::timestamptz + i * make_interval(secs => ${stepSeconds})`;
  const series = sql`generate_series(0, ${n - 1}) i`;
  const query = {
    audit_log: sql`INSERT INTO audit_log (time, organization_id, action, category)
      SELECT ${time}, ${t.org}, ${label}, 'config_change' FROM ${series}`,
    detection_events: sql`INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title, service, log_level, log_message)
      SELECT ${time}, ${t.org}, ${t.project}, ${t.sigmaRule}, gen_random_uuid(), 'high', 'rule', 'api', 'error', ${label} FROM ${series}`,
    alert_history: sql`INSERT INTO alert_history (time, rule_id, log_count, triggered_at, error)
      SELECT ${time}, ${t.alertRule}, 1, ${time}, ${label} FROM ${series}`,
    logs: sql`INSERT INTO logs (time, project_id, service, level, message)
      SELECT ${time}, ${t.project}, ${label}, 'info', ${NGINX} FROM ${series}`,
  }[table];
  await query.execute(db);
}

/**
 * OLD rows per tenant in one chunk, compressed as the policy does, then LATE
 * rows into the same chunk, then ANALYZE.
 */
async function seed(table: Table, ageDays: number): Promise<Tenant[]> {
  await sql`SELECT drop_chunks(${table}::regclass, older_than => now() - interval '1 day')`.execute(db);
  const list = await tenants();
  const at = new Date(Date.now() - ageDays * 86_400_000);
  at.setUTCHours(1, 0, 0, 0);
  for (const t of list) await insertRows(table, t, at, OLD, 10, 'old');
  await sql`SELECT compress_chunk(c) FROM show_chunks(${table}::regclass, older_than => now() - interval '1 day') c`.execute(db);
  for (const t of list) await insertRows(table, t, new Date(at.getTime() + 5), LATE, 250, 'late');
  await sql.raw(`ANALYZE ${table}`).execute(db);
  const { rows } = await sql<{ n: number }>`
    SELECT COUNT(*)::int AS n FROM timescaledb_information.chunks WHERE hypertable_name = ${table} AND is_compressed
  `.execute(db);
  expect(rows[0].n).toBeGreaterThan(0);
  return list;
}

describe('writes on compressed chunks with late rows', () => {
  beforeAll(async () => {
    pool.on('connect', onConnect);
    await forEachPoolClient(noIndexScan);
  });

  afterAll(async () => {
    pool.off('connect', onConnect);
    await forEachPoolClient('RESET enable_indexscan');
  });

  it('audit retention deletes every expired entry at the first run and reports them', async () => {
    const list = await seed('audit_log', 40);
    const target = list[3];
    await retentionService.updateOrganizationAuditRetention(target.org, 30);

    // Whole compressed batches are dropped, not decompressed: a backlog bigger
    // than the decompression limit goes in one run.
    await forEachPoolClient(`SET timescaledb.max_tuples_decompressed_per_dml_transaction = ${LATE * 2}`);
    const first = await retentionService.executeAuditRetentionForAllOrganizations().finally(() =>
      forEachPoolClient('RESET timescaledb.max_tuples_decompressed_per_dml_transaction')
    );
    expect(first.results).toEqual([{ organizationId: target.org, entriesDeleted: OLD + LATE }]);
    expect(first.totalEntriesDeleted).toBe(OLD + LATE);

    const second = await retentionService.executeAuditRetentionForAllOrganizations();
    expect(second.results).toEqual([{ organizationId: target.org, entriesDeleted: 0 }]);

    const left = await sql<{ org: string; n: number }>`
      SELECT organization_id AS org, COUNT(*)::int AS n FROM audit_log GROUP BY 1
    `.execute(db);
    expect(left.rows.find((r) => r.org === target.org)).toBeUndefined();
    expect(left.rows).toHaveLength(ORGS - 1);
    for (const r of left.rows) expect(r.n).toBe(OLD + LATE);
  }, 120_000);

  it('linking detections to an incident links compressed and late events', async () => {
    const list = await seed('detection_events', 20);
    const target = list[3];
    // The oldest events: one compressed batch of the organization (500 of its
    // 1500 compressed rows) holds them.
    const pick = (label: string, n: number) => sql<{ id: string }>`
      SELECT id FROM detection_events WHERE organization_id = ${target.org} AND log_message = ${label} ORDER BY time LIMIT ${n}
    `.execute(db);
    const ids = [...(await pick('old', 15)).rows, ...(await pick('late', 5)).rows].map((r) => r.id);

    // Only the batches of the events' time range are decompressed.
    await forEachPoolClient('SET timescaledb.max_tuples_decompressed_per_dml_transaction = 1000');
    await addDetections(target.incident, { organizationId: target.org, detectionIds: ids }, { userId: null }).finally(() =>
      forEachPoolClient('RESET timescaledb.max_tuples_decompressed_per_dml_transaction')
    );

    const linked = await db
      .selectFrom('detection_events')
      .select('id')
      .where('incident_id', '=', target.incident)
      .execute();
    expect(linked.map((r) => r.id).sort()).toEqual([...ids].sort());
    const incident = await db.selectFrom('incidents').select('detection_count').where('id', '=', target.incident).executeTakeFirstOrThrow();
    expect(incident.detection_count).toBe(20);
  }, 120_000);

  it('marking an alert as notified reaches a compressed row', async () => {
    const list = await seed('alert_history', 40);
    const pick = async (label: string) =>
      (await db.selectFrom('alert_history').select('id').where('rule_id', '=', list[3].alertRule).where('error', '=', label).limit(1).executeTakeFirstOrThrow()).id;
    const old = await pick('old');
    const late = await pick('late');

    await alertsService.markAsNotified(old);
    await alertsService.markAsNotified(late, 'smtp down');

    const rows = await db.selectFrom('alert_history').select(['id', 'notified', 'error']).where('id', 'in', [old, late]).execute();
    expect(rows.find((r) => r.id === old)).toMatchObject({ notified: true, error: null });
    expect(rows.find((r) => r.id === late)).toMatchObject({ notified: false, error: 'smtp down' });
    const touched = await sql<{ n: number }>`SELECT COUNT(*)::int AS n FROM alert_history WHERE error IS NULL OR error = 'smtp down'`.execute(db);
    expect(touched.rows[0].n).toBe(2);
  }, 120_000);

  it('a log pipeline updates a log of a compressed chunk', async () => {
    const list = await seed('logs', 3);
    const target = list[3];
    await pipelineService.create({
      organizationId: target.org,
      projectId: target.project,
      name: 'nginx',
      steps: [{ type: 'parser', parser: 'nginx' }],
    });
    pipelineService.invalidateCache(target.org);
    const pick = async (label: string) =>
      db.selectFrom('logs').select(['id', 'time']).where('project_id', '=', target.project).where('service', '=', label).limit(1).executeTakeFirstOrThrow();
    const logs = [await pick('old'), await pick('late')];

    await processLogPipeline({
      data: {
        logs: logs.map((l) => ({ id: l.id, time: new Date(l.time).toISOString(), message: NGINX, metadata: null })),
        projectId: target.project,
        organizationId: target.org,
      } as LogPipelineJobData,
    } as Job<LogPipelineJobData>);

    const updated = await db.selectFrom('logs').select(['id', 'metadata']).where('project_id', '=', target.project).where('metadata', 'is not', null).execute();
    expect(updated.map((r) => r.id).sort()).toEqual(logs.map((l) => l.id).sort());
    for (const r of updated) expect((r.metadata as Record<string, unknown>).client_ip).toBe('10.0.0.1');
  }, 120_000);
});
