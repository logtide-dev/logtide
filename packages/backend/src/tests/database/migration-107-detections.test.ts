import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import { sql } from 'kysely';
import { db } from '../../database/index.js';
import { createTestContext, createTestSigmaRule } from '../helpers/factories.js';

describe('migration 107: detections', () => {
  it('a deleted rule leaves its detections, a deleted organization does not', async () => {
    const { organization, project } = await createTestContext();
    const rule = await createTestSigmaRule({ organizationId: organization.id });
    await db
      .insertInto('detection_events')
      .values({
        time: new Date(), organization_id: organization.id, project_id: project.id, sigma_rule_id: rule.id, log_id: crypto.randomUUID(),
        severity: 'high', rule_title: 'Kept title', service: 'api', log_level: 'error', log_message: 'x',
      } as never)
      .execute();
    const rows = () => db.selectFrom('detection_events').select('rule_title').where('organization_id', '=', organization.id).execute();
    await db.deleteFrom('sigma_rules').where('id', '=', rule.id).where('organization_id', '=', organization.id).execute();
    expect(await rows()).toEqual([{ rule_title: 'Kept title' }]);
    await db.deleteFrom('organizations').where('id', '=', organization.id).execute();
    expect(await rows()).toEqual([]);
  });

  it('one live row per key, project and organization; any number of released ones', async () => {
    const { organization, project } = await createTestContext();
    const add = (project_id: string | null, released_at: Date | null) =>
      db.insertInto('incident_grouping_keys').values({ organization_id: organization.id, project_id, grouping_key: 'ip:1.2.3.4', incident_id: null, released_at }).execute();
    for (const p of [project.id, null]) {
      await add(p, new Date());
      await add(p, new Date());
      await add(p, null);
      await expect(add(p, null)).rejects.toMatchObject({ code: '23505' });
    }
  });

  it('lookups by detection id and log id have an index', async () => {
    const { rows } = await sql<{ indexname: string }>`SELECT indexname FROM pg_indexes WHERE tablename = 'detection_events'`.execute(db);
    const names = rows.map((r) => r.indexname);
    for (const name of ['idx_detection_events_id', 'idx_detection_events_log', 'idx_detection_events_pending']) expect(names).toContain(name);
  });
});
