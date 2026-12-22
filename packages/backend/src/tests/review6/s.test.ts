import crypto from 'crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { sql } from 'kysely';
import { db } from '../../database/index.js';
import { incidentsService } from '../../modules/incidents/service.js';
import { openOrUpdateExternal, NEW_INCIDENTS_PER_HOUR } from '../../modules/incidents/external.js';
import { receiversService } from '../../modules/receivers/service.js';
import { notificationChannelsService } from '../../modules/notification-channels/service.js';
import { incidentNotificationQueue } from '../../queue/jobs/incident-notification.js';
import { processReceiverEvent } from '../../queue/jobs/receiver-event.js';
import { travelConfigSchema } from '../../modules/siem/detectors/travel/config.js';
import { SIGN_IN_DEFINITIONS } from '../../modules/siem/detectors/travel/definitions.js';
import { cleanTravelData } from '../../modules/siem/detectors/travel/retention.js';
import { processSignIns } from '../../modules/siem/detectors/travel/service.js';
import { flushNotices } from '../../modules/siem/grouping/notify.js';
import { sweepRisk, evaluateRisk } from '../../modules/siem/risk/open.js';
import { forgetEntities, listEntities } from '../../modules/siem/risk/entities.js';
import { loadHistory, databaseNow } from '../../modules/siem/risk/history.js';
import { scoreAt } from '../../modules/siem/risk/score.js';
import { batch, enable, riskIncidents, score } from '../modules/siem/risk/helpers.js';
import { incidentsOf, setup, type Setup } from '../modules/siem/grouping/helpers.js';

const say = (o: unknown) => { const e = new Error(`RESULT ${JSON.stringify(o)}`); e.stack = e.message; throw e; };
const short = (rows: any[]) => rows.map((i) => `${i.title}|${i.status}|n${i.detection_count}`);
beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(incidentNotificationQueue, 'add').mockResolvedValue({} as never); });
afterEach(() => vi.restoreAllMocks());

const CITY: Record<string, any> = { '81.2.69.1': ['Milan', 'IT', 45.46, 9.19], '81.2.69.2': ['Singapore', 'SG', 1.35, 103.82] };
const lookup = (ip: string) => { const f = CITY[ip]; return f ? { city: f[0], countryCode: f[1], latitude: f[2], longitude: f[3], accuracy: 20 } : null; };
const login = (user: string, ip: string, minutesAgo: number) => ({ id: crypto.randomUUID(), service: 'sshd', level: 'info', message: `Accepted password for ${user}`, metadata: { ssh_user: user, ssh_ip: ip }, time: new Date(Date.now() - minutesAgo * 60_000).toISOString() as never });
const travel = (s: Setup, over: object = {}) => db.insertInto('detectors').values({ organization_id: s.orgId, type: 'impossible_travel', name: 'T', state: 'production', config: JSON.stringify(travelConfigSchema.parse({ signIns: [SIGN_IN_DEFINITIONS[0].source] })), ...over } as never).returningAll().executeTakeFirstOrThrow();
const go = (s: Setup, ...logs: any[]) => processSignIns({ organizationId: s.orgId, projectId: s.projectId, logs }, lookup);

describe('risk', () => {
  // A second attacker on a host whose incident is open, five medium detections one job at a time.
  for (const on of [false, true]) it(`R1 second attacker, score ${on ? 'on' : 'off'}`, async () => {
    const s = await setup();
    if (on) await enable(s);
    const host = { metadata: { host: 'web-1' } };
    await batch(s, [{ rule: await s.rule('critical', 'Old'), ip: '81.2.69.10', ...host }]);
    await incidentsService.update((await incidentsOf(s.orgId))[0].id, s.orgId, { status: 'investigating' }, s.user.id);
    await db.updateTable('incidents').set({ pending_notice: null, notified_at: new Date() }).where('organization_id', '=', s.orgId).execute();
    const brute = await s.rule('medium', 'Brute force');
    for (let i = 0; i < 30; i++) await batch(s, [{ rule: brute, ip: '81.2.70.99', ...host }]);
    const all = await incidentsOf(s.orgId);
    say({ on, incidents: short(all), notices: all.map((i) => i.pending_notice) });
  });

  it('R2 handled incident and one weak signal', async () => {
    const s = await setup();
    await enable(s);
    const host = { metadata: { host: 'web-1' } };
    await batch(s, [{ rule: await s.rule('high'), ip: '81.2.69.10', ...host }, { rule: await s.rule('high'), ip: '81.2.69.10', ...host }, { rule: await s.rule('medium'), ip: '81.2.69.10', ...host }]);
    await incidentsService.update((await incidentsOf(s.orgId))[0].id, s.orgId, { status: 'resolved' }, s.user.id);
    const after = (await score(s, 'host', 'web-1')).score;
    const seen: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      await batch(s, [{ rule: await s.rule('low', `Low ${i}`), ...host }]);
      const risk = (await riskIncidents(s.orgId)).filter((x) => x.status === 'open');
      seen.push(short(risk));
      for (const r of risk) await incidentsService.update(r.id, s.orgId, { status: 'false_positive' }, s.user.id);
    }
    say({ after, seen });
  });

  const ON = [false, true];
  const view = async (s: Setup) => (await incidentsOf(s.orgId)).map((i: any) => `${i.title}|n${i.detection_count}|${i.pending_notice ? 'tells' : '-'}`);
  const quietFirst = async (s: Setup) => { const [f] = await incidentsOf(s.orgId); await incidentsService.update(f.id, s.orgId, { status: 'investigating' }, s.user.id); await db.updateTable('incidents').set({ pending_notice: null, notified_at: new Date() }).where('organization_id', '=', s.orgId).execute(); };

  it('S1 several attackers and users on one host', async () => {
    const out: any = {};
    for (const on of ON) {
      const s = await setup(); if (on) await enable(s, { users: true });
      await batch(s, [{ rule: await s.rule('critical', 'Old'), ip: '81.2.69.10', metadata: { host: 'web-1', user: 'admin' } }]);
      await quietFirst(s);
      const rs = [await s.rule('medium', 'A'), await s.rule('medium', 'B')];
      for (let i = 0; i < 6; i++) for (const [n, user] of [[21, 'admin'], [22, 'mario'], [23, 'anna']] as const) await batch(s, [{ rule: rs[i % 2], ip: `81.2.70.${n}`, metadata: { host: 'web-1', user } }]);
      out[on ? 'on' : 'off'] = (await view(s)).sort();
    }
    say({ same: JSON.stringify(out.on) === JSON.stringify(out.off), ...out });
  }, 60_000);

  it('S2 signals without an address, on the host of an open incident', async () => {
    const out: any = {};
    for (const on of ON) {
      const s = await setup(); if (on) await enable(s);
      await batch(s, [{ rule: await s.rule('critical', 'Old'), ip: '81.2.69.10', metadata: { host: 'web-1' } }]);
      await quietFirst(s);
      const r = await s.rule('medium', 'New malware');
      for (let i = 0; i < 12; i++) await batch(s, [{ rule: r, metadata: { host: 'web-1' } }]);
      out[on ? 'on' : 'off'] = await view(s);
    }
    say(out);
  });

  it('S3 a host over the threshold only through others', async () => {
    const s = await setup(); await enable(s);
    for (let i = 0; i < 9; i++) await batch(s, [{ rule: await s.rule('medium', `Probe ${i}`), ip: `81.2.71.${10 + i}`, metadata: { host: 'web-1' } }]);
    const [i] = await incidentsOf(s.orgId);
    (incidentNotificationQueue.add as any).mockClear();
    await flushNotices(s.orgId);
    const job = (incidentNotificationQueue.add as any).mock.calls[0]?.[1];
    say({ all: await view(s), d: i.description, start: i.time_window_start, services: i.affected_services, job: job && [job.title, job.description, job.affectedServices] });
  });

  it('S4 closing one attacker, then the attack of the others goes on', async () => {
    const out: any = {};
    for (const how of ['left open', 'resolved', 'false_positive'] as const) {
      const s = await setup(); await enable(s);
      // Six addresses, one medium each, of six rules: 90 points on the host, no incident.
      for (let i = 0; i < 6; i++) await batch(s, [{ rule: await s.rule('medium', `P${i}`), ip: `81.2.72.${10 + i}`, metadata: { host: 'web-1' } }]);
      const before = (await score(s, 'host', 'web-1')).score;
      // An unrelated single detection an analyst files and closes.
      if (how !== 'left open') {
        const noise = await s.rule('low', 'Noise');
        const { createFromDetections } = await import('../../modules/siem/incident-actions.js');
        const ids = await batch(s, [{ rule: noise, ip: '81.2.73.1', metadata: { host: 'web-1' } }]);
        const id = await createFromDetections({ organizationId: s.orgId, detectionIds: ids }, { userId: s.user.id });
        await incidentsService.update(id, s.orgId, { status: how }, s.user.id);
      }
      const after = (await score(s, 'host', 'web-1')).score;
      await batch(s, [{ rule: await s.rule('medium', 'P7'), ip: '81.2.72.30', metadata: { host: 'web-1' } }]);
      out[how] = { before, after, risk: (await riskIncidents(s.orgId)).length };
    }
    say(out);
  }, 60_000);
});

const seed = (s: Setup, rows: number, hosts: number, days: number, tag: string, o: { rules?: number; severity?: string; from?: number } = {}) => sql`
  INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title, service, log_level, log_message, category, entities, primary_entity_type, primary_entity_value, grouping_state, grouping_key)
  SELECT now() - make_interval(secs => ${(o.from ?? 0) * 86_400}::float8 + (i::float8 / ${rows}) * ${days * 86_400}::float8), ${s.orgId}, ${s.projectId}, md5('rule' || (i % ${sql.lit(o.rules ?? 3)}))::uuid, gen_random_uuid(), ${o.severity ?? 'informational'}, 'Rule', 'api', 'info', 'x', 'security',
    jsonb_build_array(jsonb_build_object('type','host','value', ${tag} || (i % ${hosts}), 'isPublicIp', false), jsonb_build_object('type','user','value','u' || (i % 50), 'isPublicIp', false)),
    'host', ${tag} || (i % ${hosts}), 'apart', 'rule:x:host:' || ${tag} || (i % ${hosts})
  FROM generate_series(1, ${rows}) i`.execute(db);
const ms = async (f: () => Promise<unknown>) => { const t = performance.now(); await f(); return Math.round(performance.now() - t); };
const newest = async (s: Setup) => (await db.selectFrom('detection_events').select('id').where('organization_id', '=', s.orgId).orderBy('time', 'desc').limit(1).execute())[0].id;

describe('cost and truth of the score', () => {
  it('C1 one new detection on a noisy host', async () => {
    const s = await setup(); await enable(s); const out: any[] = []; let had = 0;
    for (const n of [1_000, 10_000, 50_000]) {
      await seed(s, n - had, 1, 6, 'noisy'); had = n;
      await sql`ANALYZE detection_events`.execute(db);
      const id = await newest(s);
      const judged = [await ms(() => evaluateRisk(s.orgId, [id], { sweep: true })), await ms(() => evaluateRisk(s.orgId, [id], { sweep: true }))];
      out.push([n, judged, `job then ${await ms(() => evaluateRisk(s.orgId, [id]))}`]);
    }
    say(out);
  }, 240_000);

  it('C3 the list', async () => {
    const s = await setup(); await enable(s); const out: any[] = []; let had = 0;
    for (const n of [20_000, 100_000, 200_000]) {
      await seed(s, n - had, 2_000, 13, 'h'); had = n; await sql`ANALYZE detection_events`.execute(db);
      forgetEntities(s.orgId);
      let peak = 0; let last = performance.now(); let stall = 0; const base = process.memoryUsage().heapUsed;
      const timer = setInterval(() => { const t = performance.now(); stall = Math.max(stall, t - last); last = t; peak = Math.max(peak, process.memoryUsage().heapUsed); }, 5);
      let r: any; const list = async () => { r = await listEntities({ organizationId: s.orgId, types: ['host'], includeExcluded: false, limit: 50, offset: 0 }); };
      const t = await ms(list); clearInterval(timer);
      out.push({ n, ms: t, mb: Math.round((peak - base) / 1e6), stall: Math.round(stall), again: await ms(list), cut: r.truncated });
    }
    say(out);
  }, 280_000);

  it('C4 noise of three low rules, score shown against the score of all of it; an older attack under it', async () => {
    const s = await setup(); await enable(s);
    await seed(s, 90_000, 1, 7, 'loud', { rules: 3, severity: 'low' });
    const attack = await batch(s, [{ rule: await s.rule('high', 'Attack'), metadata: { host: 'loud0' } }, { rule: await s.rule('medium', 'Attack 2'), metadata: { host: 'loud0' } }]);
    await db.updateTable('detection_events').set({ time: new Date(Date.now() - 2 * 86_400_000), log_time: new Date(Date.now() - 2 * 86_400_000) }).where('id', 'in', attack).execute();
    const shown = await score(s, 'host', 'loud0');
    const at = await databaseNow(db);
    const rows = await loadHistory(db, { organizationId: s.orgId, projectIds: [s.projectId], entities: [{ type: 'host', value: 'loud0' }], at, limit: 200_000 });
    const full = scoreAt(rows.map((r) => r.detection), at, []);
    say({ rows: rows.length, shown: shown.score, full: full.score, attackShown: shown.contributions.filter((c: any) => attack.includes(c.detectionId)).length, attackFull: full.contributions.filter((c) => attack.includes(c.detectionId)).map((c) => c.points) });
  }, 200_000);

  it('P1 a pause, then the recovery job', async () => {
    const s = await setup(); await enable(s);
    await seed(s, 60_000, 1, 6, 'busy');
    await sql`ANALYZE detection_events`.execute(db);
    await evaluateRisk(s.orgId, [await newest(s)]);
    const { record } = await import('../modules/siem/grouping/helpers.js');
    const { groupDetections } = await import('../../modules/siem/grouping/group.js');
    for (const l of ['X', 'Y', 'Z']) await groupDetections(await record(s, [{ rule: await s.rule('high', l), ip: `81.2.74.${l.charCodeAt(0)}`, metadata: { host: 'busy0' } }]), s.orgId);
    const paused = (await riskIncidents(s.orgId)).length;
    // 6,000 weak detections of other hosts after them, then the sweep.
    const byLimit = async (n: number) => { if (n) await seed(s, n, 500, 0.000003, 'other'); await sweepRisk(new Date(Date.now() + 1_000)); return (await riskIncidents(s.orgId)).length; };
    const crowded = await byLimit(6_000);
    const again = await byLimit(0);
    say({ paused, crowded, again });
  }, 200_000);
});
