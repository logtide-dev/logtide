import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { sql } from 'kysely';

vi.mock('../../../../queue/connection.js', () => ({
  createQueue: vi.fn(() => ({ add: vi.fn().mockResolvedValue({}) })),
  getConnection: () => null,
}));

import { db } from '../../../../database/index.js';
import { groupDetections } from '../../../../modules/siem/grouping/group.js';
import { recoverPending } from '../../../../modules/siem/grouping/recover.js';
import { incidentsService } from '../../../../modules/incidents/service.js';
import { addDetections, createFromDetections, deleteIncident, mergeIncidents } from '../../../../modules/siem/incident-actions.js';
import { hardDeleteProject } from '../../../../modules/organizations/purge.js';
import { createTestProject } from '../../../helpers/factories.js';
import { detectionsOf, incidentsOf, invariants, liveKeyRows, quietConsole, record, setup, times } from './helpers.js';

const IP = '81.2.69.160';
const isActive = (i: { status: string }) => i.status === 'open' || i.status === 'investigating';

describe('grouping under concurrency', () => {
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  it('ten jobs with the same attacker open one incident with every detection', async () => {
    const s = await setup();
    const rules = await Promise.all(times(3, () => s.rule('high')));
    const batches = await Promise.all(times(10, () => record(s, times(20, (i) => ({ rule: rules[i % 3], ip: IP })))));
    const outcomes = await Promise.all(batches.map((ids) => groupDetections(ids, s.orgId)));
    expect(outcomes.flatMap((o) => o.failed)).toEqual([]);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([200]);
    expect(await invariants(s.orgId, 200)).toEqual([]);
  });

  it('ten jobs with fifty addresses each and one rule open one campaign', async () => {
    const s = await setup();
    const rule = await s.rule('high');
    const batches = await Promise.all(times(10, (b) => record(s, times(50, (i) => ({ rule, ip: `81.2.${b}.${i}` })))));
    await Promise.all(batches.map((ids) => groupDetections(ids, s.orgId)));
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([500]);
    expect(await invariants(s.orgId, 500)).toEqual([]);
  });

  it('five hundred jobs, one address each, are one campaign', async () => {
    const s = await setup();
    const rule = await s.rule('high');
    const ids = await record(s, times(500, (i) => ({ rule, ip: `81.2.${i >> 8}.${i & 255}` })));
    for (let i = 0; i < ids.length; i += 25) {
      await Promise.all(ids.slice(i, i + 25).map((id) => groupDetections([id], s.orgId)));
    }
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([500]);
    expect(await invariants(s.orgId, 500)).toEqual([]);
  }, 60_000);

  it('the same detections given to two jobs and the recovery are counted once', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    const ids = await record(s, times(100, () => ({ rule, ip: IP })));
    await Promise.all([groupDetections(ids, s.orgId), groupDetections(ids, s.orgId), recoverPending(new Date(Date.now() + 600_000))]);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([100]);
    expect(await invariants(s.orgId, 100)).toEqual([]);
  });

  it('a job that dies half way leaves pending detections, and no incident without them', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    const ids = await record(s, times(10, () => ({ rule, ip: IP })));
    // The database refuses the last write of the transaction, after incident and links.
    await sql`CREATE FUNCTION test_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'killed'; END $$ LANGUAGE plpgsql`.execute(db);
    await sql`CREATE TRIGGER test_fail BEFORE INSERT ON incident_grouping_keys FOR EACH ROW EXECUTE FUNCTION test_fail()`.execute(db);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await groupDetections(ids, s.orgId)).failed).toHaveLength(10);
    } finally {
      await sql`DROP TRIGGER test_fail ON incident_grouping_keys`.execute(db);
      await sql`DROP FUNCTION test_fail()`.execute(db);
    }
    expect(await incidentsOf(s.orgId)).toEqual([]);
    expect((await detectionsOf(s.orgId)).every((d) => d.grouping_state === 'pending' && d.incident_id === null)).toBe(true);
    expect(await recoverPending(new Date(Date.now() + 600_000))).toBe(10);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([10]);
    expect(await invariants(s.orgId, 10)).toEqual([]);
  });

  /** Jobs that keep adding detections of the attacker while `analyst` acts; it returns how many it added. */
  async function underAttack(analyst: (s: Awaited<ReturnType<typeof setup>>) => Promise<number | void>) {
    const s = await setup();
    const rule = await s.rule('critical');
    let stop = false;
    let recorded = 0;
    const attack = async () => {
      while (!stop) {
        const ids = await record(s, times(5, () => ({ rule, ip: IP })));
        recorded += ids.length;
        const { failed } = await groupDetections(ids, s.orgId);
        expect(failed).toEqual([]);
      }
    };
    const attackers = [attack(), attack(), attack()];
    try {
      await vi.waitFor(async () => expect(await incidentsOf(s.orgId)).not.toEqual([]), { timeout: 10_000 });
      const added = await analyst(s);
      recorded += added ?? 0;
    } finally {
      stop = true;
      await Promise.all(attackers);
    }
    expect(await invariants(s.orgId, recorded)).toEqual([]);
    return s;
  }

  it('closing during an attack: later detections open one new linked incident', async () => {
    const s = await underAttack(async (s) => {
      for (let i = 0; i < 5; i++) {
        const active = (await incidentsOf(s.orgId)).filter(isActive);
        expect(active.length).toBeLessThanOrEqual(1);
        for (const a of active) await incidentsService.update(a.id, s.orgId, { status: 'resolved' }, s.user.id);
        await new Promise((r) => setTimeout(r, 30));
      }
    });
    const incidents = await incidentsOf(s.orgId);
    expect(incidents.filter(isActive).length).toBeLessThanOrEqual(1);
    const ids = new Set(incidents.map((i) => i.id));
    expect(incidents.slice(1).every((i) => i.previous_incident_id && ids.has(i.previous_incident_id))).toBe(true);
  }, 60_000);

  it('merging during an attack: the detections follow the older incident', async () => {
    let oldId = '';
    const s = await underAttack(async (s) => {
      const low = await s.rule('low');
      for (let i = 0; i < 5; i++) {
        const [target] = (await incidentsOf(s.orgId)).filter(isActive);
        oldId = target.id;
        const mine = await record(s, [{ rule: low, metadata: { user: `u${i}` } }]);
        await groupDetections(mine, s.orgId);
        const other = await createFromDetections({ organizationId: s.orgId, detectionIds: mine }, { userId: s.user.id });
        // The newer one first: age decides, not the order.
        const merged = await mergeIncidents(s.orgId, [other, target.id], { userId: s.user.id });
        expect(merged).toEqual({ targetId: target.id, absorbedId: other });
      }
      return 5;
    });
    const incidents = await incidentsOf(s.orgId);
    expect(incidents.filter(isActive).map((i) => i.id)).toEqual([oldId]);
    expect(new Set((await liveKeyRows(s.orgId)).map((k) => k.incident_id))).toEqual(new Set([oldId]));
  }, 60_000);

  it('absorbing the incident under attack moves its keys', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    const older = await createFromDetections(
      { organizationId: s.orgId, detectionIds: await record(s, [{ rule, metadata: { user: 'bob' } }]) },
      { userId: s.user.id }
    );
    await groupDetections(await record(s, [{ rule, ip: IP }]), s.orgId);
    const younger = (await incidentsOf(s.orgId)).find((i) => i.id !== older)!;
    const batches = await Promise.all(times(12, () => record(s, times(5, () => ({ rule, ip: IP })))));
    await Promise.all([
      ...batches.slice(0, 6).map((ids) => groupDetections(ids, s.orgId)),
      mergeIncidents(s.orgId, [younger.id, older], { userId: s.user.id }),
      ...batches.slice(6).map((ids) => groupDetections(ids, s.orgId)),
    ]);
    const incidents = await incidentsOf(s.orgId);
    expect(incidents.filter(isActive).map((i) => [i.id, i.detection_count])).toEqual([[older, 62]]);
    expect(incidents.find((i) => i.id === younger.id)).toMatchObject({
      status: 'resolved', merged_into_incident_id: older, detection_count: 0,
    });
    expect(await invariants(s.orgId, 62)).toEqual([]);
  });

  it('taking detections away and deleting incidents during an attack loses none', async () => {
    await underAttack(async (s) => {
      for (let i = 0; i < 4; i++) {
        const grouped = (await detectionsOf(s.orgId)).filter((d) => d.incident_id).slice(-3).map((d) => d.id);
        const id = await createFromDetections({ organizationId: s.orgId, detectionIds: grouped, move: true }, { userId: s.user.id });
        await addDetections(id, { organizationId: s.orgId, detectionIds: (await detectionsOf(s.orgId)).slice(0, 2).map((d) => d.id), move: true }, { userId: s.user.id });
        const [victim] = (await incidentsOf(s.orgId)).filter((x) => x.id !== id);
        if (victim) await deleteIncident(s.orgId, victim.id, { userId: s.user.id });
      }
    });
  }, 60_000);

  it('reopening while the attacker comes back never leaves two active incidents', async () => {
    for (let round = 0; round < 5; round++) {
      const s = await setup();
      const rule = await s.rule('critical');
      await groupDetections(await record(s, [{ rule, ip: IP }]), s.orgId);
      const [{ id }] = await incidentsOf(s.orgId);
      await incidentsService.update(id, s.orgId, { status: 'resolved' }, s.user.id);
      const batches = await Promise.all(times(4, () => record(s, [{ rule, ip: IP }])));
      const [reopened] = await Promise.allSettled([
        incidentsService.update(id, s.orgId, { status: 'open' }, s.user.id),
        ...batches.map((ids) => groupDetections(ids, s.orgId)),
      ]);
      const active = (await incidentsOf(s.orgId)).filter(isActive);
      expect(active).toHaveLength(1);
      if (reopened.status === 'rejected') expect(reopened.reason).toMatchObject({ code: 'key_in_use' });
      else expect(active[0].id).toBe(id);
      expect(await invariants(s.orgId, 5)).toEqual([]);
    }
  }, 60_000);

  it('two analysts create an incident from the same detections: one wins', async () => {
    const s = await setup();
    const rule = await s.rule('low');
    const detectionIds = await record(s, times(3, () => ({ rule, ip: IP })));
    await groupDetections(detectionIds, s.orgId);
    const results = await Promise.allSettled(
      times(4, () => createFromDetections({ organizationId: s.orgId, detectionIds }, { userId: s.user.id }))
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'already_in_incident' });
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3]);
    expect(await invariants(s.orgId, 3)).toEqual([]);
  });

  it('deleting a project gives the detections of the others back to grouping', async () => {
    const s = await setup();
    const doomed = await createTestProject({ organizationId: s.orgId, userId: s.user.id });
    const rule = await s.rule('critical');
    const [mine] = await record(s, [{ rule, ip: IP }]);
    await groupDetections([mine], s.orgId);
    await groupDetections(await record({ orgId: s.orgId, projectId: doomed.id }, [{ rule, ip: '81.2.69.1' }]), s.orgId);
    const other = (await incidentsOf(s.orgId)).find((i) => i.project_id === doomed.id)!;
    await addDetections(other.id, { organizationId: s.orgId, detectionIds: [mine], move: true }, { userId: s.user.id });
    await hardDeleteProject(doomed.id, { reservoir: { purgeProject: async () => ({ deleted: 0 }) } as never });
    await recoverPending(new Date(Date.now() + 600_000));
    const [detection] = await detectionsOf(s.orgId);
    expect(detection).toMatchObject({ id: mine, grouping_state: 'grouped' });
    expect(await invariants(s.orgId, 1).then((p) => p.filter((x) => !x.startsWith('count of')))).toEqual([]);
  });
});
