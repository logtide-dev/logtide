/** The last resort: when the database cannot sum in time, only a critical opens. */
import { sql } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import { db } from '../../../../database/index.js';
import { MAX_HISTORY } from '../../../../modules/siem/risk/history.js';
import { record, setup } from '../grouping/helpers.js';
import { enable, evaluateRisk, riskIncidents, score } from './helpers.js';

vi.mock('../../../../modules/siem/risk/grouped.js', () => ({ groupedScore: vi.fn().mockResolvedValue(null) }));

describe('score of a noisy entity without the database sum', () => {
  it('is marked partial and opens only for a critical', async () => {
    const s = await setup();
    await enable(s);
    await sql`
      INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title,
        service, log_level, log_message, category, entities, primary_entity_type, primary_entity_value,
        grouping_state, grouping_key)
      SELECT now() - make_interval(secs => i), ${s.orgId}, ${s.projectId}, md5('noise')::uuid, gen_random_uuid(), 'low',
        'Noise', 'api', 'info', 'x', 'security',
        '[{"type":"host","value":"web-1","isPublicIp":false}]'::jsonb, 'host', 'web-1', 'apart', 'rule:x:host:web-1'
      FROM generate_series(1, ${sql.lit(MAX_HISTORY)}) i`.execute(db);
    const evaluate = async (level: 'high' | 'critical', n: number) => {
      const rules = [];
      for (let i = 0; i < n; i++) rules.push(await s.rule(level));
      const ids = await record(s, rules.map((rule) => ({ rule, metadata: { host: 'web-1' } })));
      await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('id', 'in', ids).execute();
      await evaluateRisk(s.orgId, ids, { sweep: true });
    };
    await evaluate('high', 3);
    expect(await riskIncidents(s.orgId)).toEqual([]);
    expect(await score(s, 'host', 'web-1')).toMatchObject({ partial: true });
    await evaluate('critical', 1);
    expect(await riskIncidents(s.orgId)).toHaveLength(1);
  }, 120_000);
});
