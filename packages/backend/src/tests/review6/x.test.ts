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

describe('external', () => {
  const receiver = async (s: Setup, notify = false) => (await receiversService.createReceiver({ projectId: s.projectId, name: 'Ops', adapterType: 'grafana', incidentSettings: { output: 'incidents', notify } as never })).id;
  let clock = Date.now();
  const msg = (receiverId: string, key: string, x: object = {}) => ({ receiverId, key, status: 'open' as const, severity: 'medium' as const, title: `Alert ${key}`, occurredAt: new Date(), receivedAt: new Date((clock += 10)), ...x });

  it('E1 an incident somebody filled in is closed by the source', async () => {
    const s = await setup();
    const r = await receiver(s);
    const o: any = await openOrUpdateExternal(msg(r, 'k'));
    await incidentsService.update(o.incidentId, s.orgId, { title: 'Under analysis by me', severity: 'high', priority: 'P1', caseReference: 'CASE-7', tlp: 'AMBER' } as never, s.user.id);
    const end = await openOrUpdateExternal(msg(r, 'k', { status: 'resolved' }));
    const [i] = await incidentsOf(s.orgId);
    say({ end, status: i.status, title: i.title, ref: i.case_reference, priority: i.priority });
  });

  it('E2 flood incident edited, flap with notices', async () => {
    const s = await setup();
    const r = await receiver(s, true);
    const o: any = await openOrUpdateExternal(msg(r, 'flap'));
    await openOrUpdateExternal(msg(r, 'flap', { status: 'resolved' }));
    const calls = (incidentNotificationQueue.add as any).mock.calls.length;
    const again: any = await openOrUpdateExternal(msg(r, 'flap', { receivedAt: new Date(Date.now() + 50 * 60_000) }));
    const more = (incidentNotificationQueue.add as any).mock.calls.length - calls;
    for (let i = 0; i < NEW_INCIDENTS_PER_HOUR; i++) await openOrUpdateExternal(msg(r, `n${i}`));
    const f: any = await openOrUpdateExternal(msg(r, 'over'));
    await incidentsService.update(f.incidentId, s.orgId, { title: 'Datacenter B is down', description: 'Notes of the analyst' }, s.user.id);
    await openOrUpdateExternal(msg(r, 'over2'));
    const i = (await incidentsOf(s.orgId)).find((x) => x.id === f.incidentId)!;
    say({ again: again.action, noticesForTheSecondFiring: more, same: o.incidentId === again.incidentId, title: i.title, d: i.description?.slice(0, 40) });
  });

  const alerts = JSON.parse(readFileSync(new URL('../fixtures/wazuh/alerts-4.14.json', import.meta.url), 'utf8'));
  const wazuh = async (s: Setup) => {
    const { id } = await receiversService.createReceiver({ projectId: s.projectId, name: 'w', adapterType: 'wazuh' });
    return async (p: any) => processReceiverEvent({ id: 'j', name: 'process', data: { eventId: await receiversService.recordEvent(id, p) } } as never);
  };
  it('W1 the same alert posted twice by the retry of the integration', async () => {
    const s = await setup();
    const send = await wazuh(s);
    await send(alerts['40112']); await send(alerts['40112']);
    const n = await db.selectFrom('detection_events').select('log_id').where('organization_id', '=', s.orgId).execute();
    const logs = await db.selectFrom('logs').select('id').where('project_id', '=', s.projectId).execute();
    say({ detections: n.length, logs: logs.length });
  });
  it('W2 a package update on 12 machines, defaults', async () => {
    const s = await setup();
    const send = await wazuh(s);
    for (let h = 0; h < 12; h++) for (let f = 0; f < 6; f++) await send({ ...alerts['550'], id: `${h}.${f}`, agent: { id: `0${h + 10}`, name: `web-${h}`, ip: `10.0.0.${h}` }, syscheck: { ...alerts['550'].syscheck, path: `/usr/bin/f${f}` } });
    const all = await incidentsOf(s.orgId);
    say({ incidents: all.length, first: short(all).slice(0, 3), sev: all[0]?.severity });
  }, 120_000);

  const n = () => (incidentNotificationQueue.add as any).mock.calls.length;
  it('E3 fire and resolve in every order', async () => {
    const out: Record<string, unknown> = {};
    const M = 60_000;
    const T0 = Date.now() - 5 * 3_600_000;
    type Ev = ['F' | 'R', number, number?]; // kind, minute received, minute started or ended
    const runs: Record<string, Ev[]> = {
      'F R F': [['F', 0], ['R', 5], ['F', 40]],
      'F F(late) R': [['F', 0], ['R', 20], ['F', 10, 0]],
      'R before its F': [['R', 5, 5], ['F', 0, 0]],
      'F2 before R1': [['F', 0], ['F', 30, 30], ['R', 20, 20]],
      'R2 before F2': [['F', 0], ['R', 10], ['R', 40], ['F', 30, 30]],
      'F R R F': [['F', 0], ['R', 5], ['R', 6], ['F', 30]],
      'F R F after 2h': [['F', 0], ['R', 5], ['F', 125]],
    };
    for (const generic of [false, true]) for (const [name, events] of Object.entries(runs)) {
      const s = await setup(); const r = await receiver(s, true); const before = n(); const acts: string[] = [];
      for (const [kind, got, at] of events) {
        const when = new Date(T0 + (at ?? got) * M);
        const x: any = await openOrUpdateExternal({ ...msg(r, 'k'), status: kind === 'F' ? 'open' : 'resolved', receivedAt: new Date(T0 + got * M), occurredAt: when, ...(kind === 'F' && !generic && { startedAt: when }) } as never);
        // The clock of the notices is the server's: move what was told back as the events are.
        await db.updateTable('incidents').set({ notified_at: sql`notified_at - interval '30 minutes'` as never }).where('organization_id', '=', s.orgId).execute();
        acts.push(x.reason ?? x.action);
      }
      out[`${generic ? 'g ' : ''}${name}`] = `${acts.join(',')} => ${(await incidentsOf(s.orgId)).map((i) => i.status).join('+')} n${n() - before}`;
    }
    const e = Object.entries(out).map(([a, b]) => `${a}: ${b}`);
    const err = new Error('RESULT ' + e.slice(0, 4).join(' | ') + '\nRESULT ' + e.slice(4, 7).join(' | ') + '\nRESULT ' + e.slice(7, 11).join(' | ') + '\nRESULT ' + e.slice(11).join(' | ')); err.stack = err.message; throw err;
  }, 60_000);

  it('E4 analyst at work, then more firings; an organization token', async () => {
    const s = await setup(); const r = await receiver(s, true);
    const o: any = await openOrUpdateExternal(msg(r, 'k'));
    await incidentsService.update(o.incidentId, s.orgId, { title: 'Mine' }, s.user.id);
    const a: any[] = [];
    for (const status of ['resolved', 'open', 'resolved'] as const) a.push((await openOrUpdateExternal(msg(r, 'k', { status }))).action);
    const p: any = await openOrUpdateExternal(msg(r, 't'));
    await incidentsService.update(p.incidentId, s.orgId, { caseReference: 'SOAR-1', priority: 'P1' } as never, null);
    const token = (await openOrUpdateExternal(msg(r, 't', { status: 'resolved' }))).action;
    say({ analyst: a, titles: short(await incidentsOf(s.orgId)), changedByToken: token });
  });

  it('W3 same id: two managers, two alerts of one manager, two workers at once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const count = async (s: Setup) => [(await db.selectFrom('detection_events').select('id').where('organization_id', '=', s.orgId).execute()).length, (await db.selectFrom('logs').select('id').where('project_id', '=', s.projectId).execute()).length];
    const A = alerts['5763']; const out: any = {};
    let s = await setup(); let send = await wazuh(s);
    await send({ ...A, manager: { name: 'eu' } }); await send({ ...A, manager: { name: 'us' } }); out.managers = await count(s);
    s = await setup(); send = await wazuh(s);
    await send(A); await send({ ...alerts['40112'], id: A.id, timestamp: A.timestamp, manager: A.manager }); out.twoRules = await count(s);
    s = await setup(); send = await wazuh(s);
    const races: string[] = [];
    for (let i = 0; i < 8; i++) { const a = { ...A, id: `race.${i}` }; await Promise.all([send(a), send(a), send(a)]); }
    out.race8 = await count(s);
    out.events = await db.selectFrom('receiver_events').innerJoin('receivers', 'receivers.id', 'receiver_events.receiver_id').select(['receiver_events.status', sql<number>`count(*)::int`.as('n'), sql<string>`max(left(receiver_events.error, 60))`.as('e')]).where('receivers.project_id', '=', s.projectId).groupBy('receiver_events.status').execute();
    say(out);
  }, 60_000);

  it('W4 file integrity with other signs on the same machine, score off and on', async () => {
    const out: any = {};
    for (const on of [false, true]) {
      const s = await setup(); if (on) await enable(s); const send = await wazuh(s);
      const host = { agent: { id: '021', name: 'db-1' } };
      const fim = (rule: string, i: number) => ({ ...alerts[rule], ...host, id: `f${rule}.${i}`, syscheck: { ...alerts[rule].syscheck, path: `/usr/sbin/x${i}` } });
      await send({ ...alerts['31103'], ...host });
      for (let i = 0; i < 4; i++) await send(fim('550', i));
      await send({ ...alerts['5902'], ...host, id: 'u.1' });
      out[on ? 'on' : 'off'] = short(await incidentsOf(s.orgId));
    }
    // A package update with changed and deleted files, score on.
    const s = await setup(); await enable(s); const send = await wazuh(s);
    for (let h = 0; h < 3; h++) for (let i = 0; i < 25; i++) for (const rule of ['550', '553'])
      await send({ ...alerts[rule], id: `${h}.${rule}.${i}`, agent: { id: `0${h}`, name: `web-${h}` }, syscheck: { ...alerts[rule].syscheck, path: `/usr/bin/${rule}${i}` } });
    out.updateWithScore = short(await incidentsOf(s.orgId));
    say(out);
  }, 120_000);

  it('W5 cost of one alert in a project with old compressed logs', async () => {
    const s = await setup(); const send = await wazuh(s); const out: any[] = [];
    let had = 0;
    const time = async (tag: string) => { const t = performance.now(); await send({ ...alerts['5763'], id: `c.${tag}`, timestamp: new Date().toISOString() }); return Math.round(performance.now() - t); };
    await time('warm');
    for (const total of [100_000, 500_000]) {
      await sql`INSERT INTO logs (time, project_id, service, level, message, metadata) SELECT now() - interval '3 days' - make_interval(secs => i * 1.2), ${s.projectId}, 'api', 'info', 'request ' || i || ' ' || md5(i::text), jsonb_build_object('a', i) FROM generate_series(${sql.lit(had + 1)}, ${sql.lit(total)}) i`.execute(db);
      had = total;
      const plain = await time(`p${total}`);
      await sql`SELECT compress_chunk(c, if_not_compressed => true) FROM show_chunks('logs', older_than => INTERVAL '2 days') c`.execute(db);
      const t1 = await time(`a${total}`); const t2 = await time(`b${total}`);
      const other = await receiversService.createReceiver({ projectId: s.projectId, name: 'g', adapterType: 'generic' });
      const eventId = await receiversService.recordEvent(other.id, { message: 'x', level: 'info' });
      const t = performance.now(); await processReceiverEvent({ id: 'j', name: 'process', data: { eventId } } as never);
      out.push({ total, plain, compressed: [t1, t2], genericReceiver: Math.round(performance.now() - t) });
    }
    const [{ n: c }] = (await sql<any>`SELECT count(*)::int n FROM timescaledb_information.chunks WHERE hypertable_name = 'logs' AND is_compressed`.execute(db)).rows;
    say({ out, compressedChunks: c });
  }, 280_000);
});
