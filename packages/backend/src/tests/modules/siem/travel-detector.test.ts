/** Impossible travel from stored logs to detections, incidents, notices and the API. */
import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { db } from '../../../database/index.js';
import * as queues from '../../../queue/connection.js';
import { processSignInJob } from '../../../queue/jobs/signin-detection.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import { mergeIncidents } from '../../../modules/siem/incident-actions.js';
import { updateDetector } from '../../../modules/siem/detectors/service.js';
import { geoLite2Service } from '../../../modules/siem/geolite2-service.js';
import { reservoir } from '../../../database/reservoir.js';
import { build } from '../../../server.js';
import { previewTravel } from '../../../modules/siem/detectors/travel/analyst.js';
import { SIGN_IN_DEFINITIONS } from '../../../modules/siem/detectors/travel/definitions.js';
import { MAX_ALERTS } from '../../../modules/siem/detectors/travel/evaluate.js';
import { cleanTravelData } from '../../../modules/siem/detectors/travel/retention.js';
import { processSignIns } from '../../../modules/siem/detectors/travel/service.js';
import type { PlaceLookup, SignInLog } from '../../../modules/siem/detectors/travel/signins.js';
import { travelConfigSchema } from '../../../modules/siem/detectors/travel/config.js';
import { testSummaries } from '../../../modules/sigma/rule-test-summary.js';
import { createTestSession } from '../../helpers/auth.js';
import { createTestUser } from '../../helpers/factories.js';
import { addOrgMember } from '../incidents/fixtures.js';
import { detectionsOf, incidentsOf, quietConsole, setup, testDetectionsOf, type Setup } from './grouping/helpers.js';

const CITIES = {
  '81.2.69.1': ['Milan', 'IT', 45.46, 9.19],
  '81.2.69.2': ['Singapore', 'SG', 1.35, 103.82],
  '81.2.69.3': ['Lagos', 'NG', 6.45, 3.39],
  '81.2.69.4': ['Amsterdam', 'NL', 52.37, 4.9],
} as const;
const [MILAN, SINGAPORE, LAGOS, AMSTERDAM] = Object.keys(CITIES);

const lookup: PlaceLookup = (ip) => {
  const found = CITIES[ip as keyof typeof CITIES];
  return found ? { city: found[0], countryCode: found[1], latitude: found[2], longitude: found[3], accuracy: 20 } : null;
};

const source = SIGN_IN_DEFINITIONS[0].source;
const config = (extra: object = {}) => travelConfigSchema.parse({ signIns: [source], ...extra });

async function detector(s: Setup, overrides: Record<string, unknown> = {}, extra: object = {}) {
  return db
    .insertInto('detectors')
    .values({
      organization_id: s.orgId,
      type: 'impossible_travel',
      name: 'Travel',
      state: 'production',
      config: JSON.stringify(config(extra)),
      ...overrides,
    } as never)
    .returningAll()
    .executeTakeFirstOrThrow();
}

const login = (user: string, ip: string, minutesAgo: number): SignInLog => ({
  id: crypto.randomUUID(),
  service: 'sshd',
  level: 'info',
  message: `Accepted password for ${user} from ${ip} port 22 ssh2`,
  metadata: { ssh_user: user, ssh_ip: ip },
  time: new Date(Date.now() - minutesAgo * 60_000).toISOString() as never,
});

const run = (s: Setup, ...logs: SignInLog[]) =>
  processSignIns({ organizationId: s.orgId, projectId: s.projectId, logs }, lookup);

const addressesOf = (orgId: string) =>
  db.selectFrom('detector_addresses').selectAll().where('organization_id', '=', orgId).orderBy('ip').execute();
const loginsOf = (orgId: string) =>
  db.selectFrom('detector_logins').selectAll().where('organization_id', '=', orgId).execute();

describe('impossible travel detector', () => {
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  it('opens one incident for the address, and stores nothing twice', async () => {
    const s = await setup();
    const d = await detector(s);
    const logs = [login('mario', MILAN, 20), login('mario', SINGAPORE, 10)];
    await run(s, ...logs);
    await run(s, ...logs);

    const detections = await detectionsOf(s.orgId);
    expect(detections).toHaveLength(1);
    expect(detections[0]).toMatchObject({ detector_id: d.id, sigma_rule_id: null, grouping_state: 'grouped' });
    expect(detections[0].matched_fields).toMatchObject({ travel_user: 'mario', about_ip: SINGAPORE });
    const incidents = await incidentsOf(s.orgId);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ title: `Impossible travel from ${SINGAPORE}`, severity: 'high' });
    expect(await loginsOf(s.orgId)).toHaveLength(2);
    expect(await addressesOf(s.orgId)).toMatchObject([
      { ip: SINGAPORE, status: 'pending', incident_id: incidents[0].id },
    ]);
  });

  it('puts three users hit from one address in one incident, with one update notice an hour', async () => {
    const s = await setup();
    await detector(s);
    for (const user of ['anna', 'bruno', 'carla']) await run(s, login(user, MILAN, 20), login(user, LAGOS, 10));

    expect(await detectionsOf(s.orgId)).toHaveLength(3);
    const incidents = await incidentsOf(s.orgId);
    expect(incidents).toHaveLength(1);
    const [address] = (await addressesOf(s.orgId)).filter((a) => a.ip === LAGOS);
    expect(address).toMatchObject({ users: 3, incident_id: incidents[0].id });
    // bruno was said, carla came within the hour.
    expect(address.last_notice_at).not.toBeNull();
  });

  it('is found by two workers that store one half each', async () => {
    const s = await setup();
    await detector(s);
    await Promise.all([run(s, login('mario', MILAN, 20)), run(s, login('mario', SINGAPORE, 10))]);
    expect(await detectionsOf(s.orgId)).toHaveLength(1);
  });

  it('compares a late log with the sign-ins stored before', async () => {
    const s = await setup();
    await detector(s);
    await run(s, login('mario', MILAN, 2000), login('mario', MILAN, 5));
    expect(await detectionsOf(s.orgId)).toHaveLength(0);
    await run(s, login('mario', SINGAPORE, 1990));
    expect(await detectionsOf(s.orgId)).toHaveLength(1);
  });

  it('in test records apart, once, opens nothing and says what it would have opened', async () => {
    const s = await setup();
    const d = await detector(s, { state: 'test' });
    const logs = [login('mario', MILAN, 20), login('mario', SINGAPORE, 10)];
    await run(s, ...logs);
    await run(s, ...logs);
    expect(await detectionsOf(s.orgId)).toEqual([]);
    expect(await incidentsOf(s.orgId)).toEqual([]);
    const [found, ...more] = await testDetectionsOf(s.orgId);
    expect(more).toEqual([]);
    expect(found).toMatchObject({ detector_id: d.id, sigma_rule_id: null, mitre_tactics: ['initial-access'] });
    // The proposal is there for the analyst, without an incident and without a notice.
    expect(await addressesOf(s.orgId)).toMatchObject([{ ip: SINGAPORE, incident_id: null, last_notice_at: null }]);
    const [row] = await db.selectFrom('detectors').select('last_fired_at').where('id', '=', d.id).execute();
    expect(row.last_fired_at).not.toBeNull();
    expect(await testSummaries(s.orgId, [d.id], 'detector')).toMatchObject([{ state: 'test', detections: 1, incidents: 1 }]);

    // In production it goes on from there: the same trip is not raised again.
    await db.updateTable('detectors').set({ state: 'production' }).where('id', '=', d.id).execute();
    await run(s, ...logs);
    expect(await detectionsOf(s.orgId)).toEqual([]);
    await run(s, login('mario', LAGOS, 5));
    const raised = await detectionsOf(s.orgId);
    expect(raised.length).toBeGreaterThan(0);
    // Only trips to the new place, never the one already seen in test.
    expect(raised.map((r) => r.matched_fields?.to_ip)).toEqual(raised.map(() => LAGOS));
    expect(raised.map((r) => r.matched_fields?.travel_key)).not.toContain(found.matched_fields?.travel_key);
    expect(await testDetectionsOf(s.orgId)).toHaveLength(1);
  });

  it('takes the detections made in test with it when it is deleted', async () => {
    const s = await setup();
    const d = await detector(s, { state: 'test' });
    await run(s, login('mario', MILAN, 20), login('mario', SINGAPORE, 10));
    expect(await testDetectionsOf(s.orgId)).toHaveLength(1);
    await db.deleteFrom('detectors').where('id', '=', d.id).execute();
    expect(await testDetectionsOf(s.orgId)).toEqual([]);
  });

  it('judges nothing when off, for another project or for an excluded user', async () => {
    const s = await setup();
    await detector(s, { state: 'off' });
    await detector(s, {}, { excludedUsers: ['root'] });
    await run(s, login('root', MILAN, 20), login('root', SINGAPORE, 10));
    expect(await loginsOf(s.orgId)).toHaveLength(0);
  });

  it('honours what the analyst marked and confirmed', async () => {
    const s = await setup();
    const d = await detector(s);
    await db
      .insertInto('detector_addresses')
      .values({ organization_id: s.orgId, detector_id: d.id, ip: AMSTERDAM, status: 'vpn' } as never)
      .execute();
    await db
      .insertInto('detector_known_places')
      .values({
        organization_id: s.orgId,
        detector_id: d.id,
        user_key: 'mario',
        place_a: 'it/milan',
        place_b: 'sg/singapore',
        status: 'confirmed',
        expires_at: new Date(Date.now() + 86_400_000),
      } as never)
      .execute();
    await run(s, login('mario', MILAN, 30), login('mario', AMSTERDAM, 20), login('mario', SINGAPORE, 10));
    // Amsterdam is ignored and Milan to Singapore is known.
    expect(await detectionsOf(s.orgId)).toHaveLength(0);
  });

  it('is loud again after the proposal of the address lapsed', async () => {
    const s = await setup();
    await detector(s);
    await run(s, login('anna', MILAN, 40), login('anna', LAGOS, 30));
    await db
      .updateTable('detector_addresses')
      .set({ proposed_at: new Date(Date.now() - 8 * 86_400_000) })
      .where('organization_id', '=', s.orgId)
      .execute();
    await run(s, login('bruno', MILAN, 20), login('bruno', LAGOS, 10));
    const [address] = (await addressesOf(s.orgId)).filter((a) => a.ip === LAGOS);
    expect(address.last_notice_at).not.toBeNull();
    expect(Date.now() - new Date(address.proposed_at).getTime()).toBeLessThan(60_000);
  });

  it('keeps a user confirmed as attacked in an incident of their own', async () => {
    const s = await setup();
    await detector(s);
    await run(s, login('mario', MILAN, 40), login('mario', SINGAPORE, 30));
    const [first] = await incidentsOf(s.orgId);
    await db.updateTable('incidents').set({ status: 'resolved' }).where('id', '=', first.id).execute();
    await run(s, login('mario', LAGOS, 5));
    const titles = (await incidentsOf(s.orgId)).map((i) => i.title);
    expect(titles).toContain('Impossible travel: user mario');
  });

  it('forgets sign-ins after 30 days, and everything with the organization', async () => {
    const s = await setup();
    await detector(s);
    await run(s, login('mario', MILAN, 20));
    await cleanTravelData(new Date(Date.now() + 31 * 86_400_000));
    expect(await loginsOf(s.orgId)).toHaveLength(0);
    await run(s, login('mario', MILAN, 20), login('mario', SINGAPORE, 10));
    await db.deleteFrom('projects').where('id', '=', s.projectId).execute();
    expect(await loginsOf(s.orgId)).toHaveLength(0);
  });

  it('tries a configuration on the stored logs without storing anything', async () => {
    const s = await setup();
    await reservoir.ingest(
      [login('mario', MILAN, 20), login('mario', SINGAPORE, 10)].map((l) => ({
        projectId: s.projectId,
        service: l.service!,
        level: 'info' as const,
        message: l.message,
        metadata: l.metadata as Record<string, unknown>,
        time: new Date(l.time as unknown as string),
      })),
    );
    const result = await previewTravel(s.orgId, { config: config() }, lookup);
    expect(result).toMatchObject({ logs: 2, signIns: 2, users: 1, truncated: false });
    expect(result.alerts).toMatchObject([{ userKey: 'mario', to: { place: 'Singapore, SG' } }]);
    expect(await loginsOf(s.orgId)).toHaveLength(0);
    expect(await detectionsOf(s.orgId)).toHaveLength(0);
  });
});

describe('impossible travel under strain', () => {
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  const channel = (orgId: string, name = 'SOC') =>
    notificationChannelsService.createChannel(orgId, {
      name,
      type: 'webhook',
      config: { url: 'https://example.com/hook' },
    });
  const trip = (user: string, minutesAgo: number) => [
    login(user, MILAN, minutesAgo + 10),
    login(user, SINGAPORE, minutesAgo),
  ];
  const delivered = () => vi.spyOn(notificationChannelsService, 'sendToChannels').mockResolvedValue(new Map());

  it('tells the channels in production about an address first proposed in test', async () => {
    const s = await setup();
    const { id } = await channel(s.orgId);
    const sent = delivered();
    const d = await detector(s, { state: 'test', opens_incident: false, channel_ids: [id] });
    await run(s, ...trip('anna', 30));
    expect(sent).not.toHaveBeenCalled();
    await db.updateTable('detectors').set({ state: 'production' }).where('id', '=', d.id).execute();
    for (const user of ['bruno', 'carla', 'dario']) await run(s, ...trip(user, 10));
    // One message for the address, not one per user.
    expect(sent).toHaveBeenCalledTimes(1);

    await db
      .updateTable('detector_addresses')
      .set({ last_notice_at: new Date(Date.now() - 2 * 3_600_000) })
      .where('organization_id', '=', s.orgId)
      .execute();
    await run(s, ...trip('elena', 5));
    expect(sent).toHaveBeenCalledTimes(2);
    // carla and dario had no message of their own: the next one counts them.
    expect(sent.mock.calls[1][2].title).toBe('Impossible travel: user elena and 2 others');
  });

  it('counts in one message the users an address hit in one batch', async () => {
    const s = await setup();
    const { id } = await channel(s.orgId);
    const sent = delivered();
    await detector(s, { opens_incident: false, channel_ids: [id] });
    await run(s, ...Array.from({ length: 12 }, (_, i) => trip(`user${i}`, 10)).flat());
    expect(sent.mock.calls.map((c) => c[2].title)).toEqual(['Impossible travel: user user0 and 11 others']);
  });

  it('tells the admins once when the retries are spent', async () => {
    const s = await setup();
    const { id } = await channel(s.orgId);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(notificationChannelsService, 'sendToChannels').mockRejectedValue(new Error('gone'));
    vi.spyOn(geoLite2Service, 'lookup').mockImplementation((ip) => {
      const found = lookup(ip)!;
      return { ip, country: found.countryCode, timezone: null, subdivision: null, postalCode: null, ...found };
    });
    await detector(s, { opens_incident: false, channel_ids: [id] });
    const job = { organizationId: s.orgId, projectId: s.projectId, logs: trip('anna', 10), retry: 50 };
    await processSignInJob(job);
    await processSignInJob(job);
    const told = await db.selectFrom('notifications').select('title').where('organization_id', '=', s.orgId).execute();
    expect(told.map((n) => n.title)).toEqual(['Impossible travel: an alert may not have been sent']);
  });

  it('forgets the waiting proposals when a detector is promoted', async () => {
    const s = await setup();
    const d = await detector(s, { state: 'test' });
    await run(s, ...trip('anna', 30));
    expect(await addressesOf(s.orgId)).toHaveLength(1);
    await updateDetector(s.orgId, d.id, { state: 'production' });
    expect(await addressesOf(s.orgId)).toHaveLength(0);
  });

  it('tells again what a channel did not hear, and only there', async () => {
    const s = await setup();
    const [a, b] = [await channel(s.orgId), await channel(s.orgId, 'On call')];
    const sent = vi
      .spyOn(notificationChannelsService, 'sendToChannels')
      .mockRejectedValueOnce(new Error('database restarting'))
      .mockResolvedValueOnce(new Map([[b.id, { success: false, error: 'timeout' }]]))
      .mockResolvedValue(new Map());
    await detector(s, { opens_incident: false, channel_ids: [a.id, b.id] });
    const logs = trip('anna', 10);
    await expect(run(s, ...logs)).rejects.toThrow('Sign-ins not judged');
    await expect(run(s, ...logs)).rejects.toThrow();
    await run(s, ...logs);
    await run(s, ...logs);
    expect(sent.mock.calls.map((c) => c[0])).toEqual([[a.id, b.id], [a.id, b.id], [b.id]]);
    expect(await detectionsOf(s.orgId)).toHaveLength(1);
  });

  it('queues again only the sign-ins of the users that failed', async () => {
    const s = await setup();
    const { id } = await channel(s.orgId);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(notificationChannelsService, 'sendToChannels').mockImplementation(async (_ids, _org, context) => {
      if (context.title.includes('anna')) throw new Error('database restarting');
      return new Map();
    });
    await detector(s, { opens_incident: false, channel_ids: [id] });
    // Two addresses, so that each user has a message of their own.
    const logs = [...trip('anna', 10), login('bruno', MILAN, 20), login('bruno', LAGOS, 10)];
    const added = vi.fn(async () => ({}) as never);
    vi.spyOn(queues, 'createQueue').mockReturnValue({ add: added } as never);
    vi.spyOn(geoLite2Service, 'lookup').mockImplementation((ip) => {
      const found = lookup(ip)!;
      return { ip, country: found.countryCode, timezone: null, subdivision: null, postalCode: null, ...found };
    });
    await processSignInJob({ organizationId: s.orgId, projectId: s.projectId, logs });
    expect(added).toHaveBeenCalledTimes(1);
    const [name, data, options] = added.mock.calls[0] as unknown as [string, { logs: SignInLog[]; retry: number }, { delay: number }];
    expect([name, data.retry, options.delay]).toEqual(['detect-signins', 1, 60_000]);
    expect(data.logs.map((l) => l.id).sort()).toEqual([logs[0].id, logs[1].id].sort());
  });

  it('judges an account with 130,000 sign-ins and tells the admins once', async () => {
    const s = await setup();
    const d = await detector(s);
    await sql`
      INSERT INTO detector_logins (organization_id, project_id, detector_id, user_key, ip, place, country, latitude, longitude, accuracy_km, log_id, log_time)
      SELECT ${s.orgId}, ${s.projectId}, ${d.id}, 'deploy', ${MILAN}, 'Milan', 'IT', 45.46, 9.19, 20, gen_random_uuid(), now() - make_interval(secs => i * 19)
      FROM generate_series(1, 130000) i`.execute(db);
    await run(s, login('deploy', SINGAPORE, 0));
    await run(s, login('deploy', MILAN, 0));
    expect((await detectionsOf(s.orgId)).length).toBeGreaterThanOrEqual(1);
    const told = await db.selectFrom('notifications').selectAll().where('organization_id', '=', s.orgId).execute();
    const busy = told.filter((n) => n.title.includes('signs in very often'));
    expect(busy).toHaveLength(1);
    expect(busy[0].message).toContain('First check who is signing in and from where');
  }, 120_000);

  it('judges an account seen in thousands of places on some of them, and tells the admins', async () => {
    const s = await setup();
    const d = await detector(s);
    await sql`
      INSERT INTO detector_logins (organization_id, project_id, detector_id, user_key, ip, place, country, latitude, longitude, accuracy_km, log_id, log_time)
      SELECT ${s.orgId}, ${s.projectId}, ${d.id}, 'mario', NULL, 'town ' || i, 'XX', (i * 37) % 160 - 80, (i * 101) % 360 - 180, 5,
        gen_random_uuid(), now() - make_interval(secs => i)
      FROM generate_series(1, 20000) i`.execute(db);
    await run(s, login('mario', SINGAPORE, 0));
    const detections = await detectionsOf(s.orgId);
    expect(detections.length).toBeGreaterThan(0);
    expect(detections.length).toBeLessThanOrEqual(MAX_ALERTS);
    const told = await db.selectFrom('notifications').selectAll().where('organization_id', '=', s.orgId).execute();
    const about = told.filter((n) => n.title.includes('signs in very often'));
    expect(about).toHaveLength(1);
    expect(about[0].message).toContain('more places at once');
  }, 120_000);

  it('runs one trial at a time for an organization', async () => {
    const s = await setup();
    const [first, second] = await Promise.allSettled([
      previewTravel(s.orgId, { config: config() }, lookup),
      previewTravel(s.orgId, { config: config() }, lookup),
    ]);
    expect([first.status, second.status]).toEqual(['fulfilled', 'rejected']);
    await expect(previewTravel(s.orgId, { config: config() }, lookup)).resolves.toBeDefined();
  });

  it('deletes a sign-in dated in the future with the others', async () => {
    const s = await setup();
    await detector(s);
    await run(s, login('mario', MILAN, -60 * 24 * 365 * 5));
    expect(await loginsOf(s.orgId)).toHaveLength(1);
    await cleanTravelData(new Date(Date.now() + 31 * 86_400_000));
    expect(await loginsOf(s.orgId)).toHaveLength(0);
  });
});

describe('one user from many addresses', () => {
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  /** Address n is in a town of its own, unless `towns` says another. */
  const towns = new Map<string, number>();
  const address = (n: number) => `81.3.${n >> 8}.${n & 255}`;
  const places: PlaceLookup = (ip) => {
    if (ip === MILAN) return lookup(ip);
    const [, , high, low] = ip.split('.').map(Number);
    const n = towns.get(ip) ?? high * 256 + low;
    return { city: `town ${n}`, countryCode: 'SG', latitude: 1 + (n % 100) / 100, longitude: 103 + n / 1000, accuracy: 5 };
  };
  const go = (s: Setup, ...logs: SignInLog[]) =>
    processSignIns({ organizationId: s.orgId, projectId: s.projectId, logs }, places);
  const from = (numbers: number[]) => [
    login('mario', MILAN, 30),
    ...numbers.map((n) => login('mario', address(n), 20 - n / 100)),
  ];
  const range = (n: number, start = 1) => Array.from({ length: n }, (_, i) => start + i);
  const shape = async (s: Setup) =>
    (await incidentsOf(s.orgId))
      .map((i) => `${i.title.startsWith('Impossible travel: user') ? 'user' : 'address'} ${i.detection_count} ${i.status}`)
      .sort();

  it.each([
    [1, 1, 0],
    [5, 5, 0],
    [6, 5, 1],
    // Past 200 places a judgment leaves some out: 199 of the 250 towns are judged.
    [250, 5, 194],
  ])('%i addresses: %i incidents of an address, %i detections in one of the user', async (n, own, rest) => {
    const s = await setup();
    await detector(s);
    await go(s, ...from(range(n)));
    expect(await shape(s)).toEqual(
      [...Array(own).fill('address 1 open'), ...(rest ? [`user ${rest} open`] : [])].sort(),
    );
    if (rest) {
      const user = (await incidentsOf(s.orgId)).find((i) => i.title === 'Impossible travel: user mario')!;
      expect(user.description).toContain(`Sign-ins from ${rest} ${rest === 1 ? 'address' : 'addresses'}: 81.3.0.`);
    }
    // The score reads the addresses from the entities, whatever the incident.
    const detections = await detectionsOf(s.orgId);
    const addresses = detections.flatMap((d) =>
      (d.entities as { type: string; value: string }[]).filter((e) => e.type === 'ip' && e.value.startsWith('81.3.')),
    );
    expect(new Set(addresses.map((a) => a.value)).size).toBe(own + rest);
  }, 120_000);

  it('does the same spread over jobs, and says that it grew at most once an hour', async () => {
    const s = await setup();
    await detector(s);
    await go(s, login('mario', MILAN, 30));
    for (const n of range(8)) await go(s, login('mario', address(n), 20 - n));
    expect(await shape(s)).toEqual([...Array(5).fill('address 1 open'), 'user 3 open']);
  });

  const manyOf = async (s: Setup) =>
    (await incidentsOf(s.orgId)).find((i) => i.title === 'Impossible travel: user mario')!;

  it.each([
    ['a person', { user: true, metadata: {} }],
    ['the risk score', { user: false, metadata: { reason: 'risk_score' } }],
  ])('leaves the text of an incident opened by %s that it was merged into', async (_who, opened) => {
    const s = await setup();
    await detector(s);
    await go(s, ...from(range(6)));
    const many = await manyOf(s);
    const older = await db
      .insertInto('incidents')
      .values({
        organization_id: s.orgId,
        project_id: s.projectId,
        title: 'Older',
        description: 'What we know so far',
        severity: 'high',
        status: 'open',
        source: 'sigma',
        created_at: new Date(Date.now() - 3_600_000),
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('incident_history')
      .values({
        incident_id: older.id,
        user_id: opened.user ? s.user.id : null,
        action: 'created',
        field_name: null,
        old_value: null,
        new_value: null,
        metadata: opened.metadata,
      })
      .execute();
    const merged = await mergeIncidents(s.orgId, [older.id, many.id], { userId: s.user.id });
    expect(merged!.targetId).toBe(older.id);

    await go(s, login('mario', MILAN, 5), login('mario', address(7), 4));
    const kept = (await incidentsOf(s.orgId)).find((i) => i.id === older.id)!;
    expect(kept.detection_count).toBeGreaterThan(1);
    expect(kept.description).toBe('What we know so far');
  });

  it('tells no growth for an address already counted, also under a text written by hand', async () => {
    const s = await setup();
    await detector(s);
    await go(s, ...from(range(6)));
    const many = await manyOf(s);
    await incidentsService.update(many.id, s.orgId, { description: 'Looked at it' }, s.user.id);
    const told = new Date();
    await db.updateTable('incidents').set({ notified_at: told, pending_notice: null }).where('id', '=', many.id).execute();

    // Two hours later the same address, from another town.
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + 2 * 3_600_000);
    towns.set(address(6), 600);
    await go(s, login('mario', MILAN, 5), login('mario', address(6), 4));
    const after = await manyOf(s);
    towns.clear();
    const seen = (await detectionsOf(s.orgId)).map((d) => {
      const f = d.matched_fields as Record<string, unknown>;
      return `${f.pair} ${f.about_ip} ${f.travel_many ? 'many' : 'own'} ${d.incident_id === many.id}`;
    });
    expect({ n: after.detection_count, seen: seen.filter((x) => !x.endsWith('own false')) }).toEqual({ n: 2, seen: [] });
    expect(after.description).toBe('Looked at it');
    expect(after.pending_notice).toBeNull();
    expect(new Date(after.notified_at!).getTime()).toBe(told.getTime());
  });

  it('silences after a false positive only the addresses that were in it', async () => {
    const s = await setup();
    await detector(s);
    await go(s, ...from(range(7)));
    const user = (await incidentsOf(s.orgId)).find((i) => i.title === 'Impossible travel: user mario')!;
    await incidentsService.update(user.id, s.orgId, { status: 'false_positive' }, s.user.id);
    // Address 6 again, from another town: the same address stays silent.
    towns.set(address(6), 600);
    await go(s, login('mario', MILAN, 5), login('mario', address(6), 4));
    expect(await shape(s)).not.toContain('user 1 open');
    // A new address is another matter.
    await go(s, login('mario', address(9), 2));
    expect(await shape(s)).toContain('user 1 open');
    towns.clear();
  });
});

describe('detectors API', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  async function client(userId: string) {
    const { token } = await createTestSession(userId);
    return async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
      return { status: res.statusCode, body: res.body ? res.json() : null };
    };
  }

  const BASE = '/api/v1/siem/detectors';

  it('creates in test, promotes by hand, and keeps members and strangers out', async () => {
    const s = await setup();
    const member = await createTestUser();
    await addOrgMember(s.orgId, member.id, 'member');
    const stranger = await setup();
    const [owner, plain, other] = await Promise.all([client(s.user.id), client(member.id), client(stranger.user.id)]);
    const body = { organizationId: s.orgId, type: 'impossible_travel', name: 'Travel', config: { signIns: [source] } };

    expect((await plain('POST', BASE, body)).status).toBe(403);
    expect((await other('POST', BASE, body)).status).toBe(403);
    expect((await owner('POST', BASE, { ...body, state: 'production' })).status).toBe(400);
    const created = await owner('POST', BASE, body);
    expect(created.status).toBe(201);
    expect(created.body.detector).toMatchObject({ state: 'test', opensIncident: true, severity: 'high' });
    const id = created.body.detector.id as string;
    const own = `organizationId=${s.orgId}`;
    const theirs = `organizationId=${stranger.orgId}`;

    expect((await plain('GET', `${BASE}?${own}`)).body.detectors).toHaveLength(1);
    expect((await plain('PATCH', `${BASE}/${id}`, { organizationId: s.orgId, state: 'off' })).status).toBe(403);
    expect((await owner('PATCH', `${BASE}/${id}`, { organizationId: s.orgId, state: 'production' })).status).toBe(200);
    for (const path of ['', '/known-places', '/addresses']) {
      expect((await other('GET', `${BASE}/${id}${path}?${theirs}`)).status).toBe(404);
    }
    expect((await other('DELETE', `${BASE}/${id}?${theirs}`)).status).toBe(404);
    expect(
      (await other('PUT', `${BASE}/${id}/addresses`, { organizationId: stranger.orgId, ip: LAGOS, status: 'vpn' })).status,
    ).toBe(404);
    expect((await other('POST', `${BASE}/${id}/erase-user`, { organizationId: stranger.orgId, userKey: 'x' })).status).toBe(404);
    expect((await owner('GET', `${BASE}/definitions?${own}`)).body.definitions).toHaveLength(2);

    // What every kind of detector shares.
    const trial = { organizationId: s.orgId, type: 'impossible_travel', config: { signIns: [source] } };
    expect((await plain('POST', `${BASE}/preview`, trial)).status).toBe(403);
    expect((await owner('POST', `${BASE}/preview`, trial)).body).toMatchObject({ logs: 0, alerts: [] });
    expect((await owner('POST', `${BASE}/preview`, { ...trial, config: {} })).status).toBe(400);
    expect((await owner('POST', BASE, { ...body, emailRecipients: ['a@example.com'] })).status).toBe(400);
    const [listed] = (await owner('GET', `${BASE}?${own}`)).body.detectors;
    expect(listed.summary).toEqual({ proposedAddresses: 0, proposedPlaces: 0 });
  });

  it('confirms places, decides addresses and erases a person, all in the audit log', async () => {
    const s = await setup();
    const owner = await client(s.user.id);
    const d = await detector(s);
    const at = `${BASE}/${d.id}`;
    const own = `organizationId=${s.orgId}`;
    await run(s, login('mario', MILAN, 20), login('mario', SINGAPORE, 10));

    const confirmed = await owner('POST', `${at}/known-places`, {
      organizationId: s.orgId,
      userKey: 'mario',
      places: ['sg/singapore', 'it/milan'],
    });
    expect(confirmed.status).toBe(201);
    const places = (await owner('GET', `${at}/known-places?${own}`)).body.places;
    expect(places).toMatchObject([{ userKey: 'mario', status: 'confirmed', places: ['it/milan', 'sg/singapore'] }]);
    expect((await owner('DELETE', `${at}/known-places/${confirmed.body.id}?${own}`)).status).toBe(204);

    expect(
      (await owner('PUT', `${at}/addresses`, { organizationId: s.orgId, ip: SINGAPORE, status: 'office' })).status,
    ).toBe(204);
    const { addresses } = (await owner('GET', `${at}/addresses?${own}`)).body;
    expect(addresses).toMatchObject([{ ip: SINGAPORE, status: 'office', decidedBy: s.user.id }]);
    expect((await owner('DELETE', `${at}/addresses/${addresses[0].id}?${own}`)).status).toBe(204);

    const erased = await owner('POST', `${at}/erase-user`, { organizationId: s.orgId, userKey: 'mario' });
    expect(erased.body).toEqual({ signIns: 2, places: 1 });

    const actions = await db
      .selectFrom('audit_log')
      .select('action')
      .where('organization_id', '=', s.orgId)
      .where('action', 'like', 'detector.%')
      .execute();
    expect(actions.map((a) => a.action).sort()).toEqual([
      'detector.address_changed',
      'detector.address_changed',
      'detector.known_place_changed',
      'detector.known_place_changed',
      'detector.user_erased',
    ]);
  });
});
