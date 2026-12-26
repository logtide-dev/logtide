import { describe, expect, it } from 'vitest';
import { db } from '../../../../database/index.js';
import { DAY, record, setup } from './helpers.js';

describe('recording old detections in tests', () => {
  it('works across the weekly parts of the table, and changes only the time', async () => {
    const s = await setup();
    const hit = { rule: await s.rule(), ip: '203.0.113.7', metadata: { nested: { list: [1, 'two'] } } };
    const [fresh] = await record(s, [hit]);
    // more than a week: in another part of the table whatever the day
    const [old] = await record(s, [hit], { ago: 8 * DAY });
    const rows = await db.selectFrom('detection_events').selectAll().where('organization_id', '=', s.orgId).execute();
    expect(rows).toHaveLength(2);
    const [a, b] = [fresh, old].map((id) => rows.find((r) => r.id === id)!);
    expect(Math.round((a.time.getTime() - b.time.getTime()) / DAY)).toBe(8);
    const same = ({ id: _id, time: _time, log_id: _log, created_at: _created, log_time: _logTime, ...rest }: Record<string, unknown>) => rest;
    expect(same(b)).toEqual(same(a));
  });
});
