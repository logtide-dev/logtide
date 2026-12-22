import { sql } from 'kysely';
import { expect, it } from 'vitest';
import { db } from '../../../../database/index.js';
import { groupedScore, termsQuery } from '../../../../modules/siem/risk/grouped.js';
import { databaseNow } from '../../../../modules/siem/risk/history.js';
import { setup } from '../grouping/helpers.js';

it('measures the calculation in the database', async () => {
  const s = await setup();
  const entity = { type: 'host' as const, value: 'web-1' };
  const report: string[] = [];
  let had = 0;
  for (const total of [50_000, 200_000]) {
    await sql`
      INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title,
        service, log_level, log_message, category, entities, primary_entity_type, primary_entity_value, grouping_state, grouping_key)
      SELECT now() - make_interval(secs => (i % 100003) * 6.0), ${s.orgId}, ${s.projectId}, md5('r' || (i % 20))::uuid,
        gen_random_uuid(), 'low', 'r', 'api', 'info', 'x', 'security',
        '[{"type":"host","value":"web-1","isPublicIp":false}]'::jsonb, 'host', 'web-1', 'apart', 'k'
      FROM generate_series(${sql.lit(had + 1)}, ${sql.lit(total)}) i`.execute(db);
    had = total;
    await sql`ANALYZE detection_events`.execute(db);
    const at = await databaseNow(db);
    const asked = { organizationId: s.orgId, projectId: s.projectId, entity, at, since: new Date(0), timeoutMs: 60_000 };
    for (let run = 0; run < 2; run++) {
      const start = performance.now();
      const found = (await groupedScore(db, asked))!;
      report.push(`${total} rows run ${run}: ${Math.round(performance.now() - start)} ms, ${found.terms.length} terms, score ${found.shown.score}`);
    }
    const query = termsQuery(asked, { own: new Set(), resets: [], manual: [], dismissed: -Infinity, mutes: [] });
    const compiled = query.compile(db);
    const plan = await db.executeQuery<{ 'QUERY PLAN': string }>({ ...compiled, sql: `EXPLAIN (ANALYZE, BUFFERS) ${compiled.sql}` });
    for (const row of plan.rows) {
      const line = row['QUERY PLAN'];
      if (/Scan|Execution|Sort Method|WindowAgg|Disk/.test(line)) report.push(line.trim().replace(/\(cost=[^)]*\)/, '').slice(0, 130));
    }
  }
  expect(report).toEqual([]);
}, 600_000);
