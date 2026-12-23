/**
 * Judging sign-ins never holds a worker slot waiting. On graphile-worker, whose
 * five slots every queue shares, and then what a restart leaves behind.
 */
import crypto from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';

/** The modules again, as a process without Redis has them. */
async function graphile() {
  vi.resetModules();
  const real = await vi.importActual<typeof import('../../../config/index.js')>('../../../config/index.js');
  vi.doMock('../../../config/index.js', () => ({ ...real, config: { ...real.config, REDIS_URL: undefined } }));
  const queues = await import('../../../queue/connection.js');
  const { db } = await import('../../../database/index.js');
  await (await import('../../../database/reservoir.js')).reservoirReady;
  const { setup } = await import('./grouping/helpers.js');
  const { createSignInWorker } = await import('../../../queue/jobs/signin-detection.js');
  const travel = await import('../../../modules/siem/detectors/travel/service.js');
  const { travelConfigSchema } = await import('../../../modules/siem/detectors/travel/config.js');
  const { SIGN_IN_DEFINITIONS } = await import('../../../modules/siem/detectors/travel/definitions.js');
  const { geoLite2Service } = await import('../../../modules/siem/geolite2-service.js');
  return { queues, db, setup, createSignInWorker, travel, travelConfigSchema, SIGN_IN_DEFINITIONS, geoLite2Service };
}

describe('judging sign-ins and the worker slots', () => {
  let m: Awaited<ReturnType<typeof graphile>>;
  let workers: { close(): Promise<void> }[] = [];
  let answered: (at: number) => void;

  beforeAll(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    m = await graphile();
    vi.spyOn(m.geoLite2Service, 'lookup').mockReturnValue({
      ip: '81.2.69.2', country: 'SG', countryCode: 'SG', city: 'Singapore', latitude: 1.35, longitude: 103.82,
      accuracy: 20, timezone: null, subdivision: null, postalCode: null,
    });
    workers = [m.createSignInWorker(), m.queues.createWorker('travel-test-other', async () => answered(Date.now()))];
    await m.queues.startQueueWorkers();
  }, 60_000);

  afterAll(async () => {
    for (const worker of workers) await worker.close();
    await m.queues.shutdownQueueSystem();
    vi.doUnmock('../../../config/index.js');
    // Whatever this file set up on graphile is not for the files after it.
    vi.resetModules();
    vi.restoreAllMocks();
  });

  async function watched(users: string[], places: number) {
    const s = await m.setup();
    const d = await m.db
      .insertInto('detectors')
      .values({
        organization_id: s.orgId,
        type: 'impossible_travel',
        name: 'Travel',
        state: 'production',
        config: JSON.stringify(m.travelConfigSchema.parse({ signIns: [m.SIGN_IN_DEFINITIONS[0].source] })),
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    for (const user of users) {
      await sql`
        INSERT INTO detector_logins (organization_id, project_id, detector_id, user_key, ip, place, country, latitude, longitude, accuracy_km, log_id, log_time, created_at)
        SELECT ${s.orgId}, ${s.projectId}, ${d.id}, ${user}, NULL, 'town ' || i, 'XX', (i * 37) % 160 - 80, (i * 101) % 360 - 180, 5,
          gen_random_uuid(), now() - make_interval(secs => i), now() - make_interval(secs => i)
        FROM generate_series(1, ${places}::int) i`.execute(m.db);
    }
    return s;
  }
  const batch = (s: { orgId: string; projectId: string }, user: string) => ({
    organizationId: s.orgId,
    projectId: s.projectId,
    logs: [
      {
        id: crypto.randomUUID(),
        service: 'sshd',
        level: 'info',
        message: `Accepted password for ${user}`,
        metadata: { ssh_user: user, ssh_ip: '81.2.69.2' },
        time: new Date().toISOString() as never,
      },
    ],
  });
  const waiting = (orgId: string) =>
    m.db
      .selectFrom('detector_known_places')
      .select('user_key')
      .where('organization_id', '=', orgId)
      .where('place_a', '=', '')
      .execute();
  const judgedUsers = async (orgId: string) =>
    new Set(
      (await m.db.selectFrom('detection_events').select(sql<string>`matched_fields->>'travel_user'`.as('user')).where('organization_id', '=', orgId).execute()).map((r) => r.user),
    );

  it('lets a job of another organization through within two seconds of a burst, and judges every user', async () => {
    expect(m.queues.getQueueBackend()).toBe('graphile');
    const users = Array.from({ length: 8 }, (_, i) => `bot${i}`);
    const s = await watched(users, 20_000);
    const queue = m.queues.createQueue('signin-detection');
    for (let i = 0; i < 40; i++) await queue.add('detect-signins', batch(s, users[i % users.length]));
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const asked = Date.now();
    const done = new Promise<number>((resolve) => (answered = resolve));
    await m.queues.createQueue('travel-test-other').add('notice', {});
    expect((await done) - asked).toBeLessThan(2_000);

    // Crowded accounts rest and the organization has a share of each minute:
    // play the minutes that follow, as the sweep would.
    await vi.waitFor(
      async () => {
        m.travel.forgetShares();
        await m.travel.sweepSignIns();
        expect(await judgedUsers(s.orgId)).toEqual(new Set(users));
      },
      { timeout: 90_000, interval: 2_000 },
    );
  }, 150_000);

  it('judges what a run that stopped left behind', async () => {
    const s = await watched(['mario'], 1);
    // Another process is at work: this one stores and leaves at once.
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const other = m.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`travel-judge:${s.orgId}`}, 0))`.execute(trx);
      held();
      await new Promise<void>((resolve) => (release = resolve));
    });
    await holding;
    const started = Date.now();
    await m.travel.processSignIns(batch(s, 'mario'));
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(await waiting(s.orgId)).toHaveLength(1);
    expect(await judgedUsers(s.orgId)).toEqual(new Set());
    release();
    await other;

    // It died before looking again: the sweep finds the note.
    await m.db
      .updateTable('detector_known_places')
      .set({ updated_at: new Date(Date.now() - 60_000) })
      .where('organization_id', '=', s.orgId)
      .where('place_a', '=', '')
      .execute();
    const errors: string[] = [];
    const heard = vi.spyOn(console, 'error').mockImplementation((...parts) => {
      errors.push(parts.map((p) => (p instanceof Error ? `${p.message} ${p.stack}` : String(p))).join(' '));
    });
    await m.travel.sweepSignIns();
    heard.mockRestore();
    expect({ errors, users: [...(await judgedUsers(s.orgId))] }).toEqual({ errors: [], users: ['mario'] });
    expect(await waiting(s.orgId)).toEqual([]);
  }, 60_000);
});
