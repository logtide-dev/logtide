/**
 * The read of one entity uses the index on entities over the whole window of
 * the score, with the older chunks compressed as the policy would leave them.
 */
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { db } from '../../../../database/index.js';
import { setup } from '../grouping/helpers.js';
import { enable } from './helpers.js';
import { evaluateRisk } from '../../../../modules/siem/risk/open.js';
import { entityDetail, listEntities } from '../../../../modules/siem/risk/entities.js';

/** Rows in the last 14 days, and the entities they are about. */
const ROWS = Number(process.env.RISK_COST_ROWS ?? 200_000);
const ENTITIES = ROWS / 20;

describe('cost of the risk score', () => {
  it('reads one entity through the index, older chunks being compressed', async () => {
    const report: string[] = [];
    const s = await setup();
    await enable(s);
    const seed = (from: number, days: number, rows: number) =>
      sql`
        INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title,
          service, log_level, log_message, category, entities, primary_entity_type, primary_entity_value,
          grouping_state, grouping_key)
        SELECT now() - make_interval(secs => ${from * 86_400}::float8 + (i::float8 / ${rows}) * ${days * 86_400}::float8),
          ${s.orgId}, ${s.projectId}, md5('rule' || (i % 7))::uuid, gen_random_uuid(), 'low', 'Rule', 'api', 'info', 'x',
          'security',
          jsonb_build_array(jsonb_build_object('type', 'host', 'value', 'h' || (i % ${ENTITIES}), 'isPublicIp', false)),
          'host', 'h' || (i % ${ENTITIES}), 'apart', 'rule:x:host:h' || (i % ${ENTITIES})
        FROM generate_series(1, ${rows}) AS i`.execute(db);
    await seed(0, 13.9, ROWS);
    await seed(22, 6, ROWS / 2);
    await sql`SELECT compress_chunk(c, if_not_compressed => true) FROM show_chunks('detection_events', older_than => INTERVAL '14 days') c`.execute(db);
    await sql`ANALYZE detection_events`.execute(db);
    const chunks = await sql<{ compressed: boolean; newest_days: number }>`
      SELECT is_compressed AS compressed, extract(epoch FROM now() - range_end) / 86400 AS newest_days
      FROM timescaledb_information.chunks WHERE hypertable_name = 'detection_events'`.execute(db);
    // Nothing of the window is compressed: a chunk is, once all it holds is older.
    expect(chunks.rows.filter((c) => c.compressed).every((c) => Number(c.newest_days) >= 14)).toBe(true);
    expect(chunks.rows.some((c) => c.compressed)).toBe(true);

    const wanted = JSON.stringify([{ type: 'host', value: 'h7' }]);
    const plan = await sql<{ 'QUERY PLAN': string }>`
      EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM detection_events d
      WHERE d.organization_id = ${s.orgId} AND d.time > now() - INTERVAL '14 days' AND d.entities @> ${wanted}::jsonb`.execute(db);
    const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
    report.push(...text.split(/\r?\n/).filter((l) => /Scan|Execution|Chunk|Buffers/.test(l)).map((l) => l.trim().slice(0, 150)).slice(0, 8));
    expect(text).toContain('idx_detection_events_entities');

    const timed = async (name: string, run: () => Promise<unknown>) => {
      const start = performance.now();
      await run();
      report.push(`${name} ${Math.round(performance.now() - start)} ms`);
    };
    const ids = (await db.selectFrom('detection_events').select('id').where('organization_id', '=', s.orgId).orderBy('time', 'desc').limit(20).execute()).map((r) => r.id);
    await timed('evaluate a batch of 20 entities', () => evaluateRisk(s.orgId, ids));
    const entity = { organizationId: s.orgId, projectId: s.projectId, entity: { type: 'host' as const, value: 'h7' }, limit: 200 };
    await timed('detail of one entity', () => entityDetail(entity));
    await timed('list', () => listEntities({ organizationId: s.orgId, types: ['host'], includeExcluded: false, limit: 50, offset: 0 }));
    report.unshift(chunks.rows.map((c) => `${c.compressed ? 'C' : 'u'}:${Math.round(Number(c.newest_days))}`).sort().join(' '));
    report.sort((x, y) => Number(y.endsWith(' ms')) - Number(x.endsWith(' ms')));
    expect(report).toEqual([]);
  }, 600_000);
});
