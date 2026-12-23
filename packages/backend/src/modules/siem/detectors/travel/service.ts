/**
 * Impossible travel: stores the sign-ins of a batch of logs, judges each user
 * and turns what is new into detections.
 */
import { sql } from 'kysely';
import { reservoir } from '../../../../database/reservoir.js';
import { createQueue } from '../../../../queue/connection.js';
import { isIP } from 'node:net';
import { withoutNames, type Severity } from '@logtide/shared';
import { db } from '../../../../database/connection.js';
import { geoLite2Service } from '../../geolite2-service.js';
import { hiddenNames } from '../../../incidents/hidden-names.js';
import { restrictedContext, restrictedIncident } from '../../../incidents/outgoing.js';
import { notificationChannelsService } from '../../../notification-channels/service.js';
import { notificationsService } from '../../../notifications/service.js';
import { afterGrouping } from '../../grouping/after.js';
import { groupDetections, keepsDescription } from '../../grouping/group.js';
import { recordDetections, type RecordedMatch } from '../../grouping/record.js';
import { lockIncidents, RetryTransaction, withRetries } from '../../grouping/store.js';
import type { DetectionEntity } from '../../grouping/entity.js';
import { travelConfigSchema, type TravelConfig } from './config.js';
import { evaluateTravelInTurns, MAX_PLACES, USUAL_PLACES } from './evaluate.js';
import { SIGN_IN_QUEUE } from './queue.js';
import { comparableIp, ipMatcher, isNotPublic, pairKey, userKey } from './places.js';
import { signInReader, type ExtractedSignIn, type PlaceLookup, type SignInLog } from './signins.js';
import type { IpUse, SignIn, TravelAlert, TravelResult } from './types.js';

export const HISTORY_DAYS = 30;
export const PROPOSAL_EXPIRY_DAYS = 7;
export const NOTICE_EVERY_MS = 3_600_000;
const DAY_MS = 86_400_000;
const EXIT_SPAN_DAYS = 7;
export const RULE_TITLE = 'Impossible travel';
const HALF_EARTH_KM = 20_040;
/** Most sign-ins of one user read for one judgment, after they are thinned. */
const MAX_ROWS = 20_000;
/** Sign-ins of one spot and address this close together are read as their first and last. */
const JUDGE_BUCKET_S = 300;
const PROPOSAL_BUCKET_S = 3_600;
/** An account with more sign-ins than this in 30 days is a machine: admins are told to exclude it. */
export const BUSY_SIGN_INS = 20_000;
const INSERT_ROWS = 1_000;
/** One run judges for an organization this long, then leaves the rest to a later job. */
const DRAIN_MS = 10_000;
const CONTINUE_AFTER_MS = 1_000;
/** A judgment that still fails after this long is given up, and the admins are told. */
const GIVE_UP_AFTER_MS = 24 * 3_600_000;
/** A busy or crowded account is judged at most this often, with all that arrived meanwhile. */
const REST_MS = 60_000;
/** The part of each minute one organization can take to judge, in one process. */
const SHARE_MS = 15_000;
const SHARE_WINDOW_MS = 60_000;
/** Past this many addresses of one user in an hour, the next ones make one incident of the user. */
const MANY_ADDRESSES = 5;
const LISTED_ADDRESSES = 10;
const HOUR = 3_600_000;
/** Alerts a job keeps for a detector without incidents before it tells them. */
const HELD_ALERTS = 1_000;

/** Some users could not be judged or told: the logs to run again. */
export class SignInsNotDone extends Error {
  constructor(
    readonly logIds: Set<string>,
    override readonly cause: unknown,
  ) {
    super('Sign-ins not judged');
  }
}

export interface SignInBatch {
  organizationId: string;
  projectId: string;
  logs: SignInLog[];
}

export interface ActiveDetector {
  id: string;
  organizationId: string;
  state: 'test' | 'production';
  severity: Severity;
  opensIncident: boolean;
  channelIds: string[];
  config: TravelConfig;
}

export const geoLookup: PlaceLookup = (ip) => geoLite2Service.lookup(ip);

/** Travel detectors that look at a project, with a config that still parses. */
export async function activeDetectors(organizationId: string, projectId?: string): Promise<ActiveDetector[]> {
  const rows = await db
    .selectFrom('detectors')
    .select(['id', 'state', 'severity', 'opens_incident', 'channel_ids', 'config'])
    .where('organization_id', '=', organizationId)
    .where('type', '=', 'impossible_travel')
    .where('state', 'in', ['test', 'production'])
    .$if(projectId !== undefined, (q) =>
      q.where((eb) => eb.or([eb('project_id', 'is', null), eb('project_id', '=', projectId!)])),
    )
    .execute();
  return rows.flatMap((row) => {
    const config = travelConfigSchema.safeParse(row.config);
    if (!config.success) {
      console.error(`[Travel] Detector ${row.id} has an unreadable configuration`);
      return [];
    }
    return [
      {
        id: row.id,
        organizationId,
        state: row.state as ActiveDetector['state'],
        severity: row.severity,
        opensIncident: row.opens_incident,
        channelIds: row.channel_ids ?? [],
        config: config.data,
      },
    ];
  });
}

/** Sign-ins of the batch by user, without excluded users. */
async function extract(detector: ActiveDetector, logs: SignInLog[], lookup: PlaceLookup) {
  const read = signInReader(detector.config.signIns, lookup);
  const excluded = new Set(detector.config.excludedUsers.map(userKey));
  const byUser = new Map<string, ExtractedSignIn[]>();
  for (const found of await read(logs)) {
    if (!found || typeof found === 'string' || excluded.has(found.userKey)) continue;
    byUser.set(found.userKey, [...(byUser.get(found.userKey) ?? []), found]);
  }
  return byUser;
}

/**
 * Stores the sign-ins of a batch and judges what waits for the organization.
 * When another run is judging it, nothing waits here: that run sees what was
 * just stored before it ends.
 */
export async function processSignIns(batch: SignInBatch, lookup: PlaceLookup = geoLookup): Promise<void> {
  const failed = new Set<string>();
  let cause: unknown;
  /** The sign-ins of this batch, by detector and user. */
  const own: OwnSignIns = new Map();
  const detectors = batch.logs.length > 0 ? await activeDetectors(batch.organizationId, batch.projectId) : [];
  for (const detector of detectors) {
    for (const [user, signIns] of await extract(detector, batch.logs, lookup)) {
      try {
        await storeSignIns(detector, batch.projectId, user, signIns);
        own.set(`${detector.id} ${user}`, signIns.map((s) => s.logId));
      } catch (error) {
        console.error(`[Travel] Sign-ins of one user not stored (detector ${detector.id}):`, error);
        for (const signIn of signIns) failed.add(signIn.logId);
        cause = error;
      }
    }
  }
  try {
    await judgeWaiting(batch.organizationId, own, new Map(batch.logs.map((l) => [l.id, l])), (ids, error) => {
      for (const id of ids) failed.add(id);
      if (ids.length > 0) cause = error;
    });
  } catch (error) {
    for (const ids of own.values()) for (const id of ids) failed.add(id);
    cause = error;
    if (failed.size === 0) throw error;
  }
  // The other users are done. Running these again stores and raises nothing twice.
  if (failed.size > 0) throw new SignInsNotDone(failed, cause);
}

/** Sign-in ids of the batch in hand, by detector and user. */
type OwnSignIns = Map<string, string[]>;

/**
 * Stores sign-ins and notes, with them, that their user waits to be judged.
 * The note is a row of the known places that no pair can be: status `learned`,
 * not used for pairs, and no places. It keeps since when.
 */
async function storeSignIns(
  detector: ActiveDetector,
  projectId: string,
  user: string,
  signIns: ExtractedSignIn[],
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    for (let i = 0; i < signIns.length; i += INSERT_ROWS) {
      await trx
        .insertInto('detector_logins')
        .values(
          signIns.slice(i, i + INSERT_ROWS).map((s) => ({
            organization_id: detector.organizationId,
            project_id: projectId,
            detector_id: detector.id,
            user_key: user,
            ip: s.ip,
            place: s.place.city!,
            country: s.place.countryCode,
            latitude: s.place.lat,
            longitude: s.place.lon,
            accuracy_km: s.place.accuracyKm ?? 0,
            log_id: s.logId,
            log_time: s.at,
          })),
        )
        .onConflict((oc) => oc.columns(['detector_id', 'log_id']).doNothing())
        .execute();
    }
    await sql`
      INSERT INTO detector_known_places AS k
        (organization_id, detector_id, user_key, place_a, place_b, status, updated_at)
      VALUES (${detector.organizationId}, ${detector.id}, ${user}, '', '', 'learned',
        date_trunc('milliseconds', clock_timestamp()))
      ON CONFLICT (detector_id, user_key, place_a, place_b) DO UPDATE
        SET updated_at = greatest(date_trunc('milliseconds', clock_timestamp()), k.updated_at + interval '1 millisecond')
    `.execute(trx);
  });
}

/** A user whose sign-ins wait to be judged. */
interface Waiting {
  id: string;
  detectorId: string;
  user: string;
  /** Sign-ins stored from here on are not judged yet. */
  since: Date;
  /** Changes when more arrive. */
  version: Date;
}

async function waitingUsers(organizationId: string): Promise<Waiting[]> {
  // An account that rested and got nothing new has nothing left to judge.
  await db
    .deleteFrom('detector_known_places')
    .where('organization_id', '=', organizationId)
    .where('status', '=', 'learned')
    .where('place_a', '=', '')
    .where('expires_at', '<=', sql<Date>`clock_timestamp()`)
    .where('updated_at', '<', sql<Date>`expires_at - make_interval(secs => ${REST_MS / 1000})`)
    .execute();
  const rows = await db
    .selectFrom('detector_known_places')
    .select(['id', 'detector_id', 'user_key', 'created_at', 'updated_at'])
    .where('organization_id', '=', organizationId)
    .where('status', '=', 'learned')
    .where('place_a', '=', '')
    .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '<=', sql<Date>`clock_timestamp()`)]))
    // Those that never had to rest first, then those noted longest ago.
    .orderBy(sql`expires_at IS NOT NULL`)
    .orderBy('updated_at')
    .limit(HELD_ALERTS)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    detectorId: r.detector_id,
    user: r.user_key,
    since: new Date(r.created_at),
    version: new Date(r.updated_at),
  }));
}

const shares = new Map<string, { from: number; spent: number }>();

/** What is left of the organization's time in this minute. */
function shareLeft(organizationId: string): { readonly left: number; spend: (ms: number) => void } {
  let share = shares.get(organizationId);
  if (!share || Date.now() - share.from >= SHARE_WINDOW_MS) {
    share = { from: Date.now(), spent: 0 };
    shares.set(organizationId, share);
  }
  const current = share;
  return {
    get left() {
      return SHARE_MS - current.spent;
    },
    spend: (ms: number) => void (current.spent += ms),
  };
}

/** For tests: a new minute. */
export const forgetShares = (): void => shares.clear();

/** The clock of the database, which dates the sign-ins and the notes. */
async function databaseNow(): Promise<Date> {
  const { rows } = await sql<{ now: Date }>`SELECT clock_timestamp() AS now`.execute(db);
  return new Date(rows[0].now);
}

/**
 * Keeps the note of a costly account and lets it rest: what arrives in the next
 * minute is judged all together after it.
 */
async function rest(organizationId: string, waiting: Waiting, startedAt: Date): Promise<void> {
  await db
    .updateTable('detector_known_places')
    .set({
      created_at: new Date(startedAt.getTime() - 60_000),
      expires_at: new Date(startedAt.getTime() + REST_MS),
    })
    .where('organization_id', '=', organizationId)
    .where('id', '=', waiting.id)
    .execute();
}

/** Forgets the note, unless more sign-ins arrived while its user was judged. */
async function judged(organizationId: string, waiting: Waiting, startedAt: Date): Promise<void> {
  const gone = await db
    .deleteFrom('detector_known_places')
    .where('organization_id', '=', organizationId)
    .where('id', '=', waiting.id)
    .where('updated_at', '=', waiting.version)
    .executeTakeFirst();
  if (Number(gone.numDeletedRows)) return;
  await db
    .updateTable('detector_known_places')
    // A minute of margin: a sign-in is dated by the start of the transaction that stored it.
    .set({ created_at: new Date(startedAt.getTime() - 60_000) })
    .where('organization_id', '=', organizationId)
    .where('id', '=', waiting.id)
    .execute();
}

/**
 * Judges the users of an organization that wait, one run at a time for each
 * organization, over every process. A run that finds another at work returns at
 * once: the one at work looks again after it has let go, so nothing is missed.
 * Past its time it leaves the rest to a job of its own.
 */
export async function judgeWaiting(
  organizationId: string,
  own: OwnSignIns,
  logs: Map<string, SignInLog>,
  onFailure: (logIds: string[], cause: unknown) => void,
): Promise<void> {
  const share = shareLeft(organizationId);
  // Past its share the organization waits: the sweep comes back to what is noted.
  if (share.left <= 0) return;
  const deadline = Date.now() + Math.min(DRAIN_MS, share.left);
  /** Those that failed here are not tried again until more arrives. */
  const failed = new Set<string>();
  const mark = (w: Waiting) => `${w.id} ${w.version.getTime()}`;
  const left = async () => (await waitingUsers(organizationId)).filter((w) => !failed.has(mark(w)));
  for (;;) {
    const ran = await db.transaction().execute(async (lock) => {
      const { rows } = await sql<{ got: boolean }>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${`travel-judge:${organizationId}`}, 0)) AS got
      `.execute(lock);
      if (!rows[0].got) return false;
      const started = Date.now();
      try {
        await judgeBatch(organizationId, await left(), deadline, own, logs, (waiting, ids, error) => {
          failed.add(mark(waiting));
          onFailure(ids, error);
        });
      } finally {
        share.spend(Date.now() - started);
      }
      return true;
    });
    if (!ran) return;
    if ((await left()).length === 0 || share.left <= 0) return;
    if (Date.now() >= deadline) {
      await createQueue<SignInBatch>(SIGN_IN_QUEUE).add(
        'detect-signins',
        { organizationId, projectId: '', logs: [] },
        { delay: CONTINUE_AFTER_MS },
      );
      return;
    }
  }
}

/** What waits since before a restart, or since a run that failed. */
export async function sweepSignIns(): Promise<void> {
  // tenant-scope-ok: finds the organizations with work, each one is then handled on its own
  const rows = await db
    .selectFrom('detector_known_places')
    .select('organization_id')
    .distinct()
    .where('status', '=', 'learned')
    .where('place_a', '=', '')
    .execute();
  for (const { organization_id: organizationId } of rows) {
    try {
      await judgeWaiting(organizationId, new Map(), new Map(), () => {});
    } catch (error) {
      console.error(`[Travel] Sign-ins of organization ${organizationId} left for the next run:`, error);
    }
  }
}

async function judgeBatch(
  organizationId: string,
  waiting: Waiting[],
  deadline: number,
  own: OwnSignIns,
  logs: Map<string, SignInLog>,
  onFailure: (waiting: Waiting, logIds: string[], cause: unknown) => void,
): Promise<void> {
  const detectors = new Map((await activeDetectors(organizationId)).map((d) => [d.id, d]));
  const mine = (w: Waiting) => own.get(`${w.detectorId} ${w.user}`) ?? [];
  const failure = async (w: Waiting, error: unknown) => {
    onFailure(w, mine(w), error);
    if (Date.now() - w.since.getTime() < GIVE_UP_AFTER_MS) return;
    await tellGivenUp(organizationId, Math.max(1, mine(w).length));
    await db
      .deleteFrom('detector_known_places')
      .where('organization_id', '=', organizationId)
      .where('id', '=', w.id)
      .execute();
  };

  // A detector without incidents tells once several are judged, to say how many an address hit.
  interface Held {
    raised: Raised[];
    users: Map<string, { waiting: Waiting; at: Date }>;
  }
  const later = new Map<ActiveDetector, Held>();
  const costly = new Set<string>();
  const done = (w: Waiting, at: Date) =>
    costly.has(w.id) ? rest(organizationId, w, at) : judged(organizationId, w, at);
  const tellLater = async (detector: ActiveDetector) => {
    const held = later.get(detector)!;
    later.delete(detector);
    let unheard = new Set<string>();
    let cause: unknown;
    try {
      await follow(detector, organizationId, held.raised);
    } catch (error) {
      console.error(`[Travel] Channels not told (detector ${detector.id}):`, error);
      unheard = error instanceof NotTold ? error.users : new Set(held.users.keys());
      cause = error;
    }
    for (const [user, { waiting: w, at }] of held.users) {
      if (unheard.has(user)) await failure(w, cause);
      else await done(w, at);
    }
  };

  for (const w of waiting) {
    if (Date.now() >= deadline) break;
    const detector = detectors.get(w.detectorId);
    try {
      const startedAt = await databaseNow();
      // Switched off: its sign-ins stay, nobody is judged.
      const judgment = detector ? await processUser(detector, w, mine(w), logs) : { raised: [], costly: false };
      const { raised } = judgment;
      if (judgment.costly) costly.add(w.id);
      if (detector && !detector.opensIncident && raised.length > 0) {
        const held: Held = later.get(detector) ?? { raised: [], users: new Map() };
        later.set(detector, held);
        held.raised.push(...raised);
        held.users.set(w.user, { waiting: w, at: startedAt });
        // What a run holds does not grow with the users that wait.
        if (held.raised.length >= HELD_ALERTS) await tellLater(detector);
        continue;
      }
      if (detector) await follow(detector, organizationId, raised);
      await done(w, startedAt);
    } catch (error) {
      console.error(`[Travel] Sign-ins of one user not judged (detector ${w.detectorId}):`, error);
      await failure(w, error);
    }
  }
  for (const detector of [...later.keys()]) await tellLater(detector);
}

/** Some notices did not go out: the users they are about. */
class NotTold extends Error {
  constructor(
    readonly users: Set<string>,
    override readonly cause: unknown,
  ) {
    super('Destination notices not delivered');
  }
}

interface Raised {
  /** Of the detection, or of its row in test_detections: then it is silent. */
  id: string;
  alert: TravelAlert;
  /** The address the detection is grouped by, null when it is grouped by user. */
  address: string | null;
  silent: boolean;
  /** The proposal of the address did not exist: it was never made, expired or dismissed. */
  newProposal: boolean;
  /** Past the addresses one user can have: it is in the user's incident for those. */
  many?: boolean;
  /** Still to tell: the channels left, or `true` while the incident work is not done. */
  toTell: string[] | boolean;
}

const travelKey = (alert: TravelAlert) => alert.key;

/**
 * Sign-ins of one user between two moments, thinned: of those from one spot and
 * address within a bucket of time only the first and the last are read, the new
 * ones first among them.
 */
async function storedSignIns(
  trx: Trx,
  detector: ActiveDetector,
  user: string,
  range: { from: Date; to: Date; bucketSeconds: number; fresh: string[]; near?: { from: Date; to: Date }; usual?: string[] },
): Promise<SignIn[]> {
  const spot = sql`ip, place, country, latitude, longitude, accuracy_km, floor(extract(epoch from log_time) / ${sql.lit(range.bucketSeconds)})`;
  const isFresh = sql`(log_id = ANY(${range.fresh}::uuid[]))`;
  // When there are too many rows, the ones closest in time to the new sign-ins decide.
  // No term without them: a constant in ORDER BY is read as a column number.
  const nearest = range.near
    ? sql`greatest(extract(epoch FROM ${range.near.from}::timestamptz - log_time), extract(epoch FROM log_time - ${range.near.to}::timestamptz), 0),`
    : sql``;
  const usually = range.usual?.length
    ? sql`(lower(coalesce(country, '') || '/' || place) = ANY(${range.usual}::text[])) DESC,`
    : sql``;
  const { rows } = await sql<{
    log_id: string;
    ip: string | null;
    place: string;
    country: string | null;
    latitude: number;
    longitude: number;
    accuracy_km: number;
    log_time: Date;
    created_at: Date;
  }>`
    SELECT log_id, ip, place, country, latitude, longitude, accuracy_km, log_time, created_at
    FROM (
      SELECT *, ${isFresh} AS fresh,
        row_number() OVER (PARTITION BY ${spot} ORDER BY ${isFresh} DESC, log_time, log_id) AS first_rank,
        row_number() OVER (PARTITION BY ${spot} ORDER BY ${isFresh} DESC, log_time DESC, log_id DESC) AS last_rank
      FROM detector_logins
      WHERE organization_id = ${detector.organizationId} AND detector_id = ${detector.id} AND user_key = ${user}
        AND log_time > ${range.from} AND log_time < ${range.to}
    ) AS thinned
    WHERE first_rank = 1 OR last_rank = 1
    ORDER BY fresh DESC, ${usually} ${nearest} log_time DESC
    LIMIT ${MAX_ROWS}
  `.execute(trx);
  return rows.map((r) => ({
    id: r.log_id,
    ip: r.ip,
    at: new Date(r.log_time),
    recordedAt: new Date(r.created_at),
    place: { lat: r.latitude, lon: r.longitude, accuracyKm: r.accuracy_km, city: r.place, countryCode: r.country ?? '' },
  }));
}

async function processUser(
  detector: ActiveDetector,
  waiting: Waiting,
  own: string[],
  logs: Map<string, SignInLog>,
): Promise<{ raised: Raised[]; costly: boolean }> {
  const { organizationId } = detector;
  const detectorId = detector.id;
  const user = waiting.user;
  let busy = 0;
  let crowded = false;

  const raised = await db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('lock_timeout', '30s', true)`.execute(trx);
    // An analyst confirming or erasing meanwhile is not to be overwritten.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`travel:${detectorId}:${user}`}, 0))`.execute(trx);

    const fresh = await trx
      .selectFrom('detector_logins')
      .select(['log_id', 'log_time', 'project_id'])
      .where('organization_id', '=', organizationId)
      .where('detector_id', '=', detectorId)
      .where('user_key', '=', user)
      .where((eb) =>
        eb.or([eb('created_at', '>=', waiting.since), eb('log_id', '=', sql<string>`ANY(${own}::uuid[])`)]),
      )
      .orderBy('log_time', 'desc')
      .limit(MAX_ROWS)
      .execute();
    if (fresh.length === 0) return [];
    // Detections are of the project of the latest new sign-in.
    const projectId = fresh[0].project_id;

    // How busy the account is, without reading its sign-ins.
    const since = new Date(Date.now() - HISTORY_DAYS * DAY_MS);
    const { n: total } = await trx
      .selectFrom('detector_logins')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('organization_id', '=', organizationId)
      .where('detector_id', '=', detectorId)
      .where('user_key', '=', user)
      .where('log_time', '>', since)
      .executeTakeFirstOrThrow();
    if (total === 0) return [];
    if (total > BUSY_SIGN_INS) busy = total;

    // Only sign-ins this close in time to a new one can make an impossible pair with it.
    const reachMs = Math.max(DAY_MS, (HALF_EARTH_KM / detector.config.maxSpeedKmh) * 3_600_000);
    const times = fresh.reduce(
      (range, s) => {
        const at = new Date(s.log_time).getTime();
        return { min: Math.min(range.min, at), max: Math.max(range.max, at) };
      },
      { min: Infinity, max: -Infinity },
    );
    const freshIds = fresh.map((s) => s.log_id);
    // Where the user usually is, and was last, before these: read first and never left out.
    const before = () =>
      trx
        .selectFrom('detector_logins')
        .select(sql<string>`lower(coalesce(country, '') || '/' || place)`.as('key'))
        .where('organization_id', '=', organizationId)
        .where('detector_id', '=', detectorId)
        .where('user_key', '=', user)
        .where('log_time', '>', since)
        .where('log_id', '!=', sql<string>`ALL(${freshIds}::uuid[])`)
        .groupBy(sql`1`)
        .limit(USUAL_PLACES);
    const usual = [
      ...new Set(
        [
          ...(await before().orderBy(sql`count(*)`, 'desc').execute()),
          ...(await before().where('log_time', '<', new Date(times.min)).orderBy(sql`max(log_time)`, 'desc').execute()),
        ].map((r) => r.key),
      ),
    ];
    const signIns = await storedSignIns(trx, detector, user, {
      from: new Date(Math.max(since.getTime(), times.min - reachMs)),
      to: new Date(times.max + reachMs),
      bucketSeconds: JUDGE_BUCKET_S,
      fresh: freshIds,
      near: { from: new Date(times.min), to: new Date(times.max) },
      usual,
    });
    if (signIns.length === 0) return [];

    const ips = [...new Set(signIns.flatMap((s) => (s.ip ? [s.ip] : [])))];
    // When this user first used each of these addresses, in the whole history.
    const firstUses = ips.length
      ? await trx
          .selectFrom('detector_logins')
          .select(['ip', sql<Date>`min(log_time)`.as('first')])
          .where('organization_id', '=', organizationId)
          .where('detector_id', '=', detectorId)
          .where('user_key', '=', user)
          .where('ip', '=', sql<string>`ANY(${ips}::text[])`)
          .where('log_time', '>', since)
          .groupBy('ip')
          .execute()
      : [];
    // One row per address, user and day is enough to count who shares an address.
    const uses = ips.length
      ? await trx
          .selectFrom('detector_logins')
          .select(['ip', 'user_key', sql<Date>`min(log_time)`.as('at')])
          .where('organization_id', '=', organizationId)
          .where('detector_id', '=', detectorId)
          .where('ip', '=', sql<string>`ANY(${ips}::text[])`)
          .where('log_time', '>', new Date(Math.max(since.getTime(), times.min - EXIT_SPAN_DAYS * DAY_MS)))
          .where('log_time', '<', new Date(times.max + EXIT_SPAN_DAYS * DAY_MS))
          .groupBy(['ip', 'user_key', sql`date_trunc('day', log_time)`])
          .limit(MAX_ROWS)
          .execute()
      : [];
    const ipUses: IpUse[] = uses.map((u) => ({ ip: u.ip!, userKey: u.user_key, at: new Date(u.at) }));

    // A proposal nobody answered lapses, and the next alert tells again.
    await trx
      .deleteFrom('detector_addresses')
      .where('organization_id', '=', organizationId)
      .where('detector_id', '=', detectorId)
      .where('status', '=', 'pending')
      .where('proposed_at', '<', new Date(Date.now() - PROPOSAL_EXPIRY_DAYS * DAY_MS))
      .execute();

    const places = await trx
      .selectFrom('detector_known_places')
      .select(['place_a', 'place_b', 'status', 'expires_at', 'last_alerted_at'])
      .where('organization_id', '=', organizationId)
      .where('detector_id', '=', detectorId)
      .where('user_key', '=', user)
      // Confirmed first: those silence, the rest only keeps a pair from being proposed.
      .orderBy(sql`status = 'confirmed'`, 'desc')
      .orderBy('updated_at', 'desc')
      .limit(MAX_ROWS)
      .execute();
    const addresses = await trx
      .selectFrom('detector_addresses')
      .select(['ip', 'status'])
      .where('organization_id', '=', organizationId)
      .where('detector_id', '=', detectorId)
      // Of the proposals waiting, only those about an address judged now.
      .where((eb) => eb.or([eb('status', '!=', 'pending'), eb('ip', '=', sql<string>`ANY(${ips}::text[])`)]))
      .execute();
    const marked = (status: string) => addresses.filter((a) => a.status === status).map((a) => a.ip);
    const settings = await trx
      .selectFrom('organization_detection_settings')
      .select('trusted_ips')
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    const userAttacked = await confirmedAttacked(organizationId, detectorId, user);
    const input = {
      userKey: user,
      ipUses,
      usualPlaces: usual,
      firstUses: firstUses.map((row) => ({ ip: row.ip!, at: new Date(row.first) })),
      confirmedPairs: places
        .filter((p) => p.status === 'confirmed' && p.expires_at)
        .map((p) => ({ pairKey: pairKey(p.place_a, p.place_b), expiresAt: new Date(p.expires_at!) })),
      alertedPairs: places.filter((p) => p.last_alerted_at).map((p) => pairKey(p.place_a, p.place_b)),
      excludedUsers: detector.config.excludedUsers,
      pendingAddresses: marked('pending'),
      attackAddresses: marked('attack'),
      userAttacked,
      settings: {
        maxSpeedKmh: detector.config.maxSpeedKmh,
        minDistanceKm: detector.config.minDistanceKm,
        vpnRanges: [...detector.config.vpnRanges, ...(settings?.trusted_ips ?? []), ...marked('vpn')],
        officeRanges: [...detector.config.officeRanges, ...marked('office')],
      },
    };
    const result = await evaluateTravelInTurns({ ...input, signIns, fresh: freshIds });
    crowded = result.crowded;
    // Pairs to propose need the whole 30 days, read more coarsely. Not worth it for a machine.
    result.proposals =
      busy || crowded
        ? []
        : (
            await evaluateTravelInTurns({
              ...input,
              signIns: await storedSignIns(trx, detector, user, {
                from: since,
                to: new Date(Date.now() + DAY_MS),
                bucketSeconds: PROPOSAL_BUCKET_S,
                fresh: [],
              }),
              fresh: [],
            })
          ).proposals;

    await storePlaces(trx, detector, user, result);

    // Addresses, in a fixed order so that two users never wait on each other in a circle.
    const made = new Set<string>();
    for (const proposal of result.addressProposals) {
      const inserted = await trx
        .insertInto('detector_addresses')
        .values({
          organization_id: organizationId,
          detector_id: detectorId,
          ip: proposal.ip,
          users: proposal.users,
          incident_id: null,
          last_notice_at: null,
          decided_by: null,
          decided_at: null,
        })
        .onConflict((oc) => oc.columns(['detector_id', 'ip']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted) made.add(proposal.ip);
    }

    const batch = { organizationId, projectId, logs: [...logs.values()] };
    return raise(trx, detector, batch, result, { addresses: marked('attack'), user: userAttacked }, made);
  });

  // Not part of the judgment: a failure here must not run it again.
  if (busy || crowded) {
    const seen = crowded
      ? `signed in from more places at once than the ${MAX_PLACES} a judgment compares`
      : `signed in ${busy} times in ${HISTORY_DAYS} days`;
    await tellBusyAccount(detector, user, seen).catch((error) =>
      console.error(`[Travel] Admins not told about a busy account (detector ${detectorId}):`, error),
    );
  }
  if (raised.length > 0) {
    await db
      .updateTable('detectors')
      .set({ last_fired_at: new Date() })
      .where('id', '=', detectorId)
      .where('organization_id', '=', organizationId)
      .execute();
  }
  return { raised, costly: busy > 0 || crowded };
}

/** Tells owners and admins, once a day, about an account that looks like a machine. */
async function tellBusyAccount(detector: ActiveDetector, user: string, seen: string): Promise<void> {
  const about = `${detector.id}:${user}`;
  const told = await db
    .selectFrom('notifications')
    .select('id')
    .where('organization_id', '=', detector.organizationId)
    .where(sql<string>`metadata->>'busyAccount'`, '=', about)
    .where('created_at', '>', new Date(Date.now() - DAY_MS))
    .limit(1)
    .executeTakeFirst();
  if (told) return;
  const admins = await db
    .selectFrom('organization_members')
    .select('user_id')
    .where('organization_id', '=', detector.organizationId)
    .where('role', 'in', ['owner', 'admin'])
    .execute();
  // In-app notices keep every name: an admin has to know whom to check.
  for (const admin of admins) {
    await notificationsService.createNotification({
      userId: admin.user_id,
      type: 'monitoring',
      title: `${RULE_TITLE}: ${user} signs in very often`,
      message:
        `${user} ${seen}. First check who is signing in and from where: ` +
        'somebody who has the password can cause this. If it is a service account, you can add it to the excluded users of the detector.',
      organizationId: detector.organizationId,
      metadata: { detectorId: detector.id, busyAccount: about },
    });
  }
}

/** Tells owners and admins, once a day, that what the retries could not do is dropped. */
export async function tellGivenUp(organizationId: string, signIns: number): Promise<void> {
  const told = await db
    .selectFrom('notifications')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where(sql<string>`metadata->>'travelGivenUp'`, '=', 'true')
    .where('created_at', '>', new Date(Date.now() - DAY_MS))
    .limit(1)
    .executeTakeFirst();
  if (told) return;
  const admins = await db
    .selectFrom('organization_members')
    .select('user_id')
    .where('organization_id', '=', organizationId)
    .where('role', 'in', ['owner', 'admin'])
    .execute();
  for (const admin of admins) {
    await notificationsService.createNotification({
      userId: admin.user_id,
      type: 'monitoring',
      title: `${RULE_TITLE}: an alert may not have been sent`,
      message: `After many tries, ${signIns} sign-ins could not be judged or their alerts sent. Check the detections and the notification destinations of the detector.`,
      organizationId,
      metadata: { travelGivenUp: true },
    });
  }
}

/**
 * A user is confirmed as attacked when an incident holding one of their travel
 * detections was resolved (not dismissed as a false positive).
 */
async function confirmedAttacked(organizationId: string, detectorId: string, user: string): Promise<boolean> {
  const found = await db
    .selectFrom('detection_events as d')
    .innerJoin('incidents as i', 'i.id', 'd.incident_id')
    .select('d.id')
    .where('d.organization_id', '=', organizationId)
    .where('i.organization_id', '=', organizationId)
    .where('d.detector_id', '=', detectorId)
    .where('d.time', '>', new Date(Date.now() - HISTORY_DAYS * DAY_MS))
    .where(sql<string>`d.matched_fields->>'travel_user'`, '=', user)
    .where('i.status', '=', 'resolved')
    .limit(1)
    .executeTakeFirst();
  return found !== undefined;
}

type Trx = Parameters<Parameters<ReturnType<typeof db.transaction>['execute']>[0]>[0];

/** Keeps what was seen of each pair: proposals and the pairs that alerted. */
async function storePlaces(trx: Trx, detector: ActiveDetector, user: string, result: TravelResult): Promise<void> {
  const own = {
    organization_id: detector.organizationId,
    detector_id: detector.id,
    user_key: user,
  };
  const row = (key: string) => {
    const [place_a, place_b] = key.split('~');
    return { ...own, place_a, place_b, confirmed_by: null, expires_at: null };
  };
  const columns = ['detector_id', 'user_key', 'place_a', 'place_b'] as const;
  for (const proposal of result.proposals) {
    await trx
      .insertInto('detector_known_places')
      .values({ ...row(proposal.pairKey), seen_days: proposal.dates, last_alerted_at: null })
      .onConflict((oc) => oc.columns(columns).doUpdateSet({ seen_days: proposal.dates, updated_at: new Date() }))
      .execute();
  }
  for (const key of new Set(result.alerts.map((a) => a.pairKey))) {
    await trx
      .insertInto('detector_known_places')
      .values({ ...row(key), last_alerted_at: new Date() })
      .onConflict((oc) => oc.columns(columns).doUpdateSet({ last_alerted_at: new Date(), updated_at: new Date() }))
      .execute();
  }
}

/**
 * Stores the alerts that have no detection yet, and returns them with those
 * stored before that are still to tell.
 */
async function raise(
  trx: Trx,
  detector: ActiveDetector,
  batch: SignInBatch,
  result: TravelResult,
  attacked: { addresses: string[]; user: boolean },
  madeProposals: Set<string>,
): Promise<Raised[]> {
  if (result.alerts.length === 0) return [];
  // Also what it raised in test: a trip is raised once, before or after it goes to production.
  const raisedIn = (table: 'detection_events' | 'test_detections') =>
    db
      .selectFrom(table)
      .select(['id', sql<Record<string, unknown>>`matched_fields`.as('fields')])
      .where('organization_id', '=', detector.organizationId)
      .where('detector_id', '=', detector.id)
      .where('time', '>', new Date(Date.now() - (HISTORY_DAYS + 1) * DAY_MS))
      .where(sql<string>`matched_fields->>'travel_key'`, '=', sql<string>`ANY(${result.alerts.map(travelKey)}::text[])`)
      .execute();
  const [real, tried] = await Promise.all([raisedIn('detection_events'), raisedIn('test_detections')]);
  const keyOf = (row: { fields: Record<string, unknown> }) => row.fields.travel_key as string;
  const known = new Set([...real, ...tried].map(keyOf));
  const untold: Raised[] = real.flatMap((row) => {
    const toTell = row.fields.travel_to_tell as string[] | boolean | undefined;
    const alert = result.alerts.find((a) => travelKey(a) === keyOf(row));
    return toTell && alert
      ? [
          {
            id: row.id,
            alert,
            address: (row.fields.travel_address as string | null) ?? null,
            silent: false,
            newProposal: row.fields.travel_new_proposal === true,
            many: !!row.fields.travel_many,
            toTell,
          },
        ]
      : [];
  });
  const alerts = result.alerts.filter((a) => !known.has(travelKey(a)));
  if (alerts.length === 0) return untold;

  // A detector without incidents says one address once an hour, however many it hits.
  const tellsAddress = new Set<string>();
  const channelsFor = async (address: string | null): Promise<string[] | boolean> => {
    if (detector.state !== 'production') return false;
    if (detector.opensIncident) return true;
    if (detector.channelIds.length === 0) return false;
    if (address === null) return detector.channelIds;
    if (tellsAddress.has(address)) return false;
    const due = await trx
      .updateTable('detector_addresses')
      .set({ last_notice_at: new Date() })
      .where('organization_id', '=', detector.organizationId)
      .where('detector_id', '=', detector.id)
      .where('ip', '=', address)
      .where((eb) =>
        eb.or([eb('last_notice_at', 'is', null), eb('last_notice_at', '<=', new Date(Date.now() - NOTICE_EVERY_MS))]),
      )
      .returning('id')
      .executeTakeFirst();
    if (due) tellsAddress.add(address);
    return due ? detector.channelIds : false;
  };

  const attack = new Set(attacked.addresses.map((ip) => comparableIp(ip)));
  const logs: SignInLog[] = [];
  const entities: { primary: DetectionEntity; all: DetectionEntity[] }[] = [];
  const addresses: (string | null)[] = [];
  const toTell: (string[] | boolean)[] = [];
  const isOffice = ipMatcher(detector.config.officeRanges);
  const flood = await manyAddresses(detector, alerts);
  /** For each alert past the addresses one user can have: the key of the user's incident for them. */
  const floods: (string | null)[] = [];
  // One incident per address while it is unexplained, else one per user.
  const addressFor = (alert: TravelAlert) => {
    const about = alert.aboutIp;
    const serious = attacked.user || [alert.from.ip, alert.to.ip].some((ip) => ip && attack.has(comparableIp(ip)!));
    return about && !serious && !isOffice(about) ? about : null;
  };
  for (const alert of alerts) {
    let address = addressFor(alert);
    const key = address === null ? null : flood.keyFor(alert, address);
    if (key !== null) address = null;
    addresses.push(address);
    floods.push(key);
    if (key === null) toTell.push(await channelsFor(address));
    // A detector without incidents says it of a user once an hour.
    else if (detector.state === 'production' && detector.opensIncident) toTell.push(true);
    else toTell.push(detector.state === 'production' && detector.channelIds.length > 0 && flood.tell(alert.userKey) ? detector.channelIds : false);
  }
  // No proposal for each of them: an address several users share is still proposed.
  const flooded = [...new Set(alerts.flatMap((a, i) => (floods[i] ? [a.aboutIp!] : [])))].filter(
    (ip) => madeProposals.has(ip) && (result.addressProposals.find((p) => p.ip === ip)?.users ?? 0) < 3,
  );
  if (flooded.length > 0) {
    await trx
      .deleteFrom('detector_addresses')
      .where('organization_id', '=', detector.organizationId)
      .where('detector_id', '=', detector.id)
      .where('status', '=', 'pending')
      .where('ip', '=', sql<string>`ANY(${flooded}::text[])`)
      .execute();
  }
  // The logs of sign-ins another batch brought, so that exceptions read the same fields.
  const inHand = new Map(batch.logs.map((l) => [l.id, l]));
  const missing = [...new Set(alerts.map((a) => a.to.id).filter((id) => !inHand.has(id)))];
  if (missing.length > 0) {
    // Without them the detection is made from what the sign-in says: never a reason not to judge.
    const found = await reservoir.getByIds({ ids: missing, projectId: batch.projectId }).catch((error) => {
      console.error('[Travel] Logs of earlier sign-ins not read:', error);
      return [];
    });
    for (const log of found) {
      inHand.set(log.id, {
        id: log.id,
        service: log.service,
        level: log.level,
        message: log.message,
        metadata: log.metadata,
        trace_id: log.traceId,
        time: log.time as never,
      });
    }
  }
  const matches: RecordedMatch[] = alerts.map((alert, i) => {
    const { from, to } = alert;
    // The sign-in that made the pair impossible can be an older, stored one.
    logs.push(
      inHand.get(to.id) ?? {
        id: to.id,
        time: to.at as never,
        service: 'sign-in',
        level: 'info',
        message: `Sign-in of ${alert.userKey} from ${to.place!.city}`,
        metadata: {},
      },
    );
    const user: DetectionEntity = { type: 'user', value: alert.userKey.toLowerCase(), isPublicIp: false };
    const ips: DetectionEntity[] = [to.ip, from.ip].flatMap((ip) =>
      ip ? [{ type: 'ip' as const, value: ip, isPublicIp: isIP(ip) !== 0 && !isNotPublic(ip) }] : [],
    );
    entities.push({ primary: user, all: [user, ...ips] });

    const address = addresses[i];

    return {
      source: { kind: 'detector', detectorId: detector.id },
      logIndex: i,
      ruleTitle: RULE_TITLE,
      ruleLevel: detector.severity,
      mitreTactics: ['initial-access'],
      mitreTechniques: ['T1078'],
      matchedFields: {
        travel_key: travelKey(alert),
        travel_user: alert.userKey,
        pair: alert.pairKey,
        from_place: `${from.place!.city}, ${from.place!.countryCode}`,
        to_place: `${to.place!.city}, ${to.place!.countryCode}`,
        from_ip: from.ip,
        to_ip: to.ip,
        from_time: from.at.toISOString(),
        to_time: to.at.toISOString(),
        distance_km: Math.round(alert.distanceKm),
        speed_kmh: alert.speedKmh === null ? null : Math.round(alert.speedKmh),
        about_ip: alert.aboutIp,
        under_review: alert.underReview,
        travel_address: address,
        travel_new_proposal: address !== null && madeProposals.has(address),
        travel_to_tell: toTell[i],
        travel_many: floods[i],
      },
      ...(floods[i] && { groupBy: { entity: user, key: floods[i]! } }),
      ...(address && {
        groupBy: {
          entity: { type: 'ip', value: address, isPublicIp: false },
          key: `travel:${detector.id}:${address}`,
        },
      }),
    };
  });

  const { ids, testIds, silent } = await recordDetections({
    organizationId: detector.organizationId,
    projectId: batch.projectId,
    logs,
    matches,
    entities: (match) => entities[match.logIndex],
  });
  return [
    ...untold,
    ...alerts.flatMap((alert, i) => {
      const id = ids[i] ?? testIds[i];
      const address = addresses[i];
      return id
        ? [
            {
              id,
              alert,
              address,
              silent: silent[i],
              newProposal: address !== null && madeProposals.has(address),
              many: floods[i] !== null,
              toTell: toTell[i],
            },
          ]
        : [];
    }),
  ];
}

/**
 * Which alerts are past the addresses one user can have in an hour. The first
 * ones make an incident per address as usual; those after them one incident of
 * the user.
 *
 * That incident has a key of its own. Marking it a false positive silences its
 * key for a day: only the addresses that were in it stay on that key, any other
 * address takes a new one, so the silence reaches no further than for an
 * incident of one address.
 */
async function manyAddresses(detector: ActiveDetector, alerts: TravelAlert[]) {
  const users = [...new Set(alerts.map((a) => a.userKey))];
  const recent = await db
    .selectFrom('detection_events as d')
    .leftJoin('incidents as i', 'i.id', 'd.incident_id')
    .select([
      sql<string>`d.matched_fields->>'travel_user'`.as('user'),
      sql<string | null>`d.matched_fields->>'about_ip'`.as('ip'),
      sql<string | null>`d.matched_fields->>'travel_many'`.as('many'),
      sql<boolean>`d.time > now() - interval '1 hour'`.as('lastHour'),
      'i.id as incident_id',
      'i.status as status',
    ])
    .where('d.organization_id', '=', detector.organizationId)
    .where('d.detector_id', '=', detector.id)
    .where('d.time', '>', new Date(Date.now() - DAY_MS))
    .where(sql<string>`d.matched_fields->>'travel_user'`, '=', sql<string>`ANY(${users}::text[])`)
    .orderBy('d.time', 'desc')
    .limit(MAX_ROWS)
    .execute();

  const of = new Map(
    users.map((user) => {
      const mine = recent.filter((r) => r.user === user);
      const hour = mine.filter((r) => r.lastHour && r.ip);
      // Addresses dismissed with such an incident, and the key that is silent for them.
      const silent = new Map(
        mine.filter((r) => r.many && r.ip && r.status === 'false_positive').map((r) => [r.ip!, r.many!]),
      );
      const dismissed = mine.find((r) => r.many && r.status === 'false_positive')?.incident_id ?? 'first';
      return [
        user,
        {
          /** Those that have an incident of their own. */
          own: new Set(hour.filter((r) => !r.many).map((r) => r.ip!)),
          seen: new Set(hour.map((r) => r.ip!)),
          silent,
          key: `travel-many:${detector.id}:${user}:${dismissed}`,
          told: hour.some((r) => r.many),
        },
      ];
    }),
  );

  return {
    /** Null when the alert keeps the incident of its address. */
    keyFor(alert: TravelAlert, address: string): string | null {
      const user = of.get(alert.userKey)!;
      const dismissed = user.silent.get(address);
      if (dismissed) return dismissed;
      if (user.own.has(address)) return null;
      if (user.seen.size < MANY_ADDRESSES) {
        user.own.add(address);
        user.seen.add(address);
        return null;
      }
      user.seen.add(address);
      return user.key;
    },
    /** True the first time in an hour, for the message of a detector without incidents. */
    tell(userKey: string): boolean {
      const user = of.get(userKey)!;
      const first = !user.told;
      user.told = true;
      return first;
    },
  };
}

/**
 * Says on the incident of a user with many addresses how many there are and
 * which, and tells once an hour that there are more than last told. A text
 * somebody else owns, or one naming other rules too, stays.
 */
async function describeMany(
  detector: ActiveDetector,
  organizationId: string,
  incidentIds: string[],
  opened: Set<string>,
): Promise<void> {
  for (const incidentId of incidentIds) {
    await withRetries(() =>
      db.transaction().execute(async (trx) => {
        const incident = (await lockIncidents(trx, organizationId, [incidentId])).get(incidentId);
        if (!incident) return;
        const rows = await trx
          .selectFrom('detection_events')
          .select([sql<string>`matched_fields->>'about_ip'`.as('ip'), sql<Date>`min(time)`.as('first')])
          .where('organization_id', '=', organizationId)
          .where('incident_id', '=', incidentId)
          .where('detector_id', '=', detector.id)
          .where(sql<boolean>`matched_fields->>'travel_many' IS NOT NULL`)
          .groupBy(sql`1`)
          .orderBy(sql`2`)
          .execute();
        if (rows.length === 0) return;
        const listed = rows.slice(0, LISTED_ADDRESSES).map((r) => r.ip);
        const more = rows.length - listed.length;
        const addresses = `${rows.length} ${rows.length === 1 ? 'address' : 'addresses'}`;
        const others = await trx
          .selectFrom('detection_events')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('incident_id', '=', incidentId)
          .where((eb) => eb.or([eb('detector_id', 'is', null), eb('detector_id', '!=', detector.id)]))
          .limit(1)
          .executeTakeFirst();
        const byHand = await keepsDescription(trx, incidentId);
        const keep = byHand || others !== undefined;
        // Once other rules are in, the text is left alone: a number in it would grow old.
        const ours = `Rule: ${RULE_TITLE}. Sign-ins from `;
        const stale = !byHand && others !== undefined && !!incident.description?.startsWith(ours);
        // By the number of addresses, not by the text: those seen when somebody was last told.
        const told = incident.notified_at ? new Date(incident.notified_at).getTime() : null;
        const before = told === null ? 0 : rows.filter((r) => new Date(r.first).getTime() <= told).length;
        // Opening notifies by itself.
        const grown =
          !opened.has(incidentId) &&
          !incident.pending_notice &&
          rows.length > before &&
          (told === null || Date.now() - told >= HOUR);
        const tail = 'All of them are in the detections of this incident.';
        const text = !keep
          ? `${ours}${addresses}: ${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}. ${tail}`
          : stale
            ? `${ours}many addresses. ${tail}`
            : null;
        if ((text === null || text === incident.description) && !grown) return;
        await trx
          .updateTable('incidents')
          .set({
            ...(text !== null && { description: text }),
            ...(grown && {
              pending_notice: JSON.stringify({
                id: crypto.randomUUID(),
                kind: 'updated',
                rules: [`sign-ins from ${addresses}`],
              }),
            }),
          })
          .where('organization_id', '=', organizationId)
          .where('id', '=', incidentId)
          .execute();
      }),
    );
  }
}

/** Records what is left to tell of a detection; `false` when nothing. */
async function stillToTell(organizationId: string, id: string, toTell: string[] | false): Promise<void> {
  await db
    .updateTable('detection_events')
    .set({
      matched_fields: sql`jsonb_set(matched_fields, '{travel_to_tell}', ${JSON.stringify(toTell)}::jsonb)` as never,
    })
    .where('organization_id', '=', organizationId)
    .where('id', '=', id)
    .execute();
}

/**
 * Incidents and notices for the new detections. Throws when something could not
 * be told: it stays noted on the detection, and the job runs again.
 */
async function follow(detector: ActiveDetector, organizationId: string, raised: Raised[]): Promise<void> {
  const loud = raised.filter((r) => !r.silent);
  if (loud.length === 0) return;
  if (!detector.opensIncident) {
    await tellChannels(detector, organizationId, loud);
    return;
  }
  const ids = loud.map((r) => r.id);
  const outcome = await groupDetections(ids, organizationId);
  if (outcome.failed.length > 0) throw new Error('Travel detections not grouped yet');
  const placed = await db
    .selectFrom('detection_events')
    .select('incident_id')
    .distinct()
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
    .where('incident_id', 'is not', null)
    .execute();
  const incidents = placed.map((r) => r.incident_id!);
  if (detector.channelIds.length > 0) {
    const channels = await notificationChannelsService.getEnabledChannelsByIds(detector.channelIds, organizationId);
    for (const incidentId of incidents) {
      const own = await notificationChannelsService.getIncidentChannels(incidentId);
      if (channels.length > 0 && own.length === 0) {
        await notificationChannelsService.setIncidentChannels(incidentId, channels.map((c) => c.id));
      }
    }
  }
  await followAddresses(detector, organizationId, loud, new Set(outcome.opened));
  await describeMany(detector, organizationId, incidents, new Set(outcome.opened));
  // Also the incidents an earlier run opened and could not notify.
  await afterGrouping(organizationId, { ...outcome, updated: [...new Set([...outcome.updated, ...incidents])] });
  for (const { id, toTell } of loud) if (toTell) await stillToTell(organizationId, id, false);
}

/**
 * For the incidents that collect one address: remember which one it is, and
 * say once, at most once an hour, that it reaches another user.
 */
async function followAddresses(
  detector: ActiveDetector,
  organizationId: string,
  raised: Raised[],
  opened: Set<string>,
): Promise<void> {
  const byAddress = new Map<string, Raised[]>();
  for (const r of raised) if (r.address) byAddress.set(r.address, [...(byAddress.get(r.address) ?? []), r]);

  for (const [ip, mine] of byAddress) {
    const ids = mine.map((r) => r.id);
    await withRetries(() => db.transaction().execute(async (trx) => {
      const placed = await trx
        .selectFrom('detection_events')
        .select('incident_id')
        .where('organization_id', '=', organizationId)
        .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
        .where('incident_id', 'is not', null)
        .limit(1)
        .executeTakeFirst();
      const incidentId = placed?.incident_id;
      if (!incidentId) return;
      // The incident first, then the address, as merging and deleting incidents do.
      if (!(await lockIncidents(trx, organizationId, [incidentId])).has(incidentId)) throw new RetryTransaction();
      const row = await trx
        .selectFrom('detector_addresses')
        .select(['id', 'last_notice_at'])
        .where('organization_id', '=', organizationId)
        .where('detector_id', '=', detector.id)
        .where('ip', '=', ip)
        .forUpdate()
        .executeTakeFirst();
      if (!row) return;

      const others = await trx
        .selectFrom('detection_events')
        .select(sql<string>`matched_fields->>'travel_user'`.as('user'))
        .distinct()
        .where('organization_id', '=', organizationId)
        .where('incident_id', '=', incidentId)
        .where('detector_id', '=', detector.id)
        .where('id', '!=', sql<string>`ALL(${ids}::uuid[])`)
        .execute();
      const before = new Set(others.map((o) => o.user));
      const users = new Set([...before, ...mine.map((r) => r.alert.userKey)]);

      const newUser = users.size > before.size;
      const lapsed = mine.some((r) => r.newProposal);
      const rested = !row.last_notice_at || Date.now() - new Date(row.last_notice_at).getTime() >= NOTICE_EVERY_MS;
      // Opening an incident notifies by itself.
      const notify = !opened.has(incidentId) && before.size > 0 && (lapsed || (newUser && rested));
      if (notify) {
        await trx
          .updateTable('incidents')
          .set({
            pending_notice: JSON.stringify({
              id: crypto.randomUUID(),
              kind: 'updated',
              rules: [`sign-ins of ${users.size} ${users.size === 1 ? 'user' : 'users'} through this address`],
            }),
          })
          .where('organization_id', '=', organizationId)
          .where('id', '=', incidentId)
          .where('pending_notice', 'is', null)
          .execute();
      }
      await trx
        .updateTable('detector_addresses')
        .set({ incident_id: incidentId, users: users.size, ...(notify && { last_notice_at: new Date() }) })
        .where('id', '=', row.id)
        .where('organization_id', '=', organizationId)
        .execute();
    }));
  }
}

/** Users of an address that no message of a detector without incidents has counted. */
async function uncounted(detector: ActiveDetector, organizationId: string, address: string, user: string) {
  const rows = await db
    .selectFrom('detection_events')
    .select(['id', sql<string>`matched_fields->>'travel_user'`.as('user')])
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', detector.id)
    .where('time', '>', new Date(Date.now() - PROPOSAL_EXPIRY_DAYS * DAY_MS))
    .where(sql<string>`matched_fields->>'travel_address'`, '=', address)
    .where(sql<string>`matched_fields->>'travel_user'`, '!=', user)
    .where(sql<boolean>`NOT matched_fields ? 'travel_counted'`)
    .limit(MAX_ROWS)
    .execute();
  return { users: new Set(rows.map((r) => r.user)).size, ids: rows.map((r) => r.id) };
}

async function markCounted(organizationId: string, ids: string[]): Promise<void> {
  await db
    .updateTable('detection_events')
    .set({ matched_fields: sql`jsonb_set(matched_fields, '{travel_counted}', 'true')` as never })
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
    .execute();
}

/** For a detector that opens no incident: the channels that have not heard yet. */
async function tellChannels(detector: ActiveDetector, organizationId: string, raised: Raised[]): Promise<void> {
  const organization = await db
    .selectFrom('organizations')
    .select('name')
    .where('id', '=', organizationId)
    .executeTakeFirst();
  const names = await hiddenNames(organizationId, raised.map((r) => r.alert.userKey));
  // One that fails never holds the others back.
  const unheard = new Set<string>();
  let cause: unknown;
  for (const { id, alert, address, many, toTell } of raised) {
    if (!Array.isArray(toTell)) continue;
    try {
      const from = alert.from.place!;
      const to = alert.to.place!;
      // Those the same address hit and no message has counted yet.
      const others = address ? await uncounted(detector, organizationId, address, alert.userKey) : { users: 0, ids: [] };
      const more = others.users ? ` and ${others.users} ${others.users === 1 ? 'other' : 'others'}` : '';
      // An analyst may have put it in a TLP:RED incident already.
      const held = await restrictedIncident(organizationId, { detectionIds: [id] });
      const context = held ? restrictedContext({ id: organizationId, name: organization?.name ?? '' }, held.incidentId) : {
        organizationId,
        organizationName: organization?.name ?? '',
        eventType: 'sigma' as const,
        title: `${withoutNames(`${RULE_TITLE}: user ${alert.userKey}`, names)}${more}`,
        message: `Sign-ins from ${from.city}, ${from.countryCode} and ${to.city}, ${to.countryCode}, ${Math.round(alert.distanceKm)} km apart.${many ? ` More than ${MANY_ADDRESSES} addresses signed in as this user in the last hour.` : ''}`,
        severity: detector.severity,
      };
      const results = await notificationChannelsService.sendToChannels(toTell, organizationId, context);
      const left = toTell.filter((channel) => results?.get(channel)?.success === false);
      if (left.length > 0) {
        unheard.add(alert.userKey);
        cause ??= new Error(`${left.length} destination notices not delivered`);
      }
      if (address && left.length < toTell.length) await markCounted(organizationId, [id, ...others.ids]);
      await stillToTell(organizationId, id, left.length > 0 ? left : false);
    } catch (error) {
      unheard.add(alert.userKey);
      cause = error;
    }
  }
  if (unheard.size > 0) throw new NotTold(unheard, cause);
}
