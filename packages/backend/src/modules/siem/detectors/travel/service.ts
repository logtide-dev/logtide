/**
 * Impossible travel: stores the sign-ins of a batch of logs, judges each user
 * and turns what is new into detections.
 */
import { sql } from 'kysely';
import { isIP } from 'node:net';
import { withoutNames, type Severity } from '@logtide/shared';
import { db } from '../../../../database/connection.js';
import { geoLite2Service } from '../../geolite2-service.js';
import { hiddenNames } from '../../../incidents/hidden-names.js';
import { restrictedContext, restrictedIncident } from '../../../incidents/outgoing.js';
import { notificationChannelsService } from '../../../notification-channels/service.js';
import { afterGrouping } from '../../grouping/after.js';
import { groupDetections } from '../../grouping/group.js';
import { recordDetections, type RecordedMatch } from '../../grouping/record.js';
import { lockIncidents, RetryTransaction, withRetries } from '../../grouping/store.js';
import type { DetectionEntity } from '../../grouping/entity.js';
import { travelConfigSchema, type TravelConfig } from './config.js';
import { evaluateTravel } from './evaluate.js';
import { comparableIp, ipMatcher, isNotPublic, pairKey, userKey } from './places.js';
import { signInReader, type ExtractedSignIn, type PlaceLookup, type SignInLog } from './signins.js';
import type { IpUse, SignIn, TravelAlert, TravelResult } from './types.js';

export const HISTORY_DAYS = 30;
export const PROPOSAL_EXPIRY_DAYS = 7;
export const NOTICE_EVERY_MS = 3_600_000;
const DAY_MS = 86_400_000;
const EXIT_SPAN_DAYS = 7;
export const RULE_TITLE = 'Impossible travel';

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
export async function activeDetectors(organizationId: string, projectId: string): Promise<ActiveDetector[]> {
  const rows = await db
    .selectFrom('detectors')
    .select(['id', 'state', 'severity', 'opens_incident', 'channel_ids', 'config'])
    .where('organization_id', '=', organizationId)
    .where('type', '=', 'impossible_travel')
    .where('state', 'in', ['test', 'production'])
    .where((eb) => eb.or([eb('project_id', 'is', null), eb('project_id', '=', projectId)]))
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

export async function processSignIns(batch: SignInBatch, lookup: PlaceLookup = geoLookup): Promise<void> {
  const detectors = await activeDetectors(batch.organizationId, batch.projectId);
  const failures: unknown[] = [];
  for (const detector of detectors) {
    for (const [user, signIns] of await extract(detector, batch.logs, lookup)) {
      try {
        await processUser(detector, batch, user, signIns);
      } catch (error) {
        console.error(`[Travel] Sign-ins of one user not judged (detector ${detector.id}):`, error);
        failures.push(error);
      }
    }
  }
  // The job runs again: what is stored already is not stored or raised twice.
  if (failures.length > 0) throw failures[0];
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
}

const travelKey = (alert: TravelAlert) => alert.key;

async function processUser(
  detector: ActiveDetector,
  batch: SignInBatch,
  user: string,
  fresh: ExtractedSignIn[],
): Promise<void> {
  const { organizationId, projectId } = batch;
  const detectorId = detector.id;

  const raised = await db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('lock_timeout', '30s', true)`.execute(trx);
    // Two workers storing one half each would otherwise both see nothing.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`travel:${detectorId}:${user}`}, 0))`.execute(trx);

    await trx
      .insertInto('detector_logins')
      .values(
        fresh.map((s) => ({
          organization_id: organizationId,
          project_id: projectId,
          detector_id: detectorId,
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

    const history = await trx
      .selectFrom('detector_logins')
      .select(['log_id', 'ip', 'place', 'country', 'latitude', 'longitude', 'accuracy_km', 'log_time', 'created_at'])
      .where('organization_id', '=', organizationId)
      .where('detector_id', '=', detectorId)
      .where('user_key', '=', user)
      .where('log_time', '>', new Date(Date.now() - HISTORY_DAYS * DAY_MS))
      .execute();
    if (history.length === 0) return [];
    const signIns: SignIn[] = history.map((r) => ({
      id: r.log_id,
      ip: r.ip,
      at: new Date(r.log_time),
      recordedAt: new Date(r.created_at),
      place: {
        lat: r.latitude,
        lon: r.longitude,
        accuracyKm: r.accuracy_km,
        city: r.place,
        countryCode: r.country ?? '',
      },
    }));

    const ips = [...new Set(signIns.flatMap((s) => (s.ip ? [s.ip] : [])))];
    const times = signIns.map((s) => s.at.getTime());
    // One row per address, user and day is enough to count who shares an address.
    const uses = ips.length
      ? await trx
          .selectFrom('detector_logins')
          .select(['ip', 'user_key', sql<Date>`min(log_time)`.as('at')])
          .where('organization_id', '=', organizationId)
          .where('detector_id', '=', detectorId)
          .where('ip', '=', sql<string>`ANY(${ips}::text[])`)
          .where('log_time', '>', new Date(Math.min(...times) - EXIT_SPAN_DAYS * DAY_MS))
          .where('log_time', '<', new Date(Math.max(...times) + EXIT_SPAN_DAYS * DAY_MS))
          .groupBy(['ip', 'user_key', sql`date_trunc('day', log_time)`])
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
      .execute();
    const addresses = await trx
      .selectFrom('detector_addresses')
      .select(['ip', 'status'])
      .where('organization_id', '=', organizationId)
      .where('detector_id', '=', detectorId)
      .execute();
    const marked = (status: string) => addresses.filter((a) => a.status === status).map((a) => a.ip);
    const settings = await trx
      .selectFrom('organization_detection_settings')
      .select('trusted_ips')
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    const userAttacked = await confirmedAttacked(organizationId, detectorId, user);
    const result = evaluateTravel({
      userKey: user,
      signIns,
      fresh: fresh.map((s) => s.logId),
      ipUses,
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
    });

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

    return raise(detector, batch, result, { addresses: marked('attack'), user: userAttacked }, made);
  });

  if (raised.length === 0) return;
  await db
    .updateTable('detectors')
    .set({ last_fired_at: new Date() })
    .where('id', '=', detectorId)
    .where('organization_id', '=', organizationId)
    .execute();
  await follow(detector, organizationId, raised);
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

/** Stores the alerts that have no detection yet. */
async function raise(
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
      .select(sql<string>`matched_fields->>'travel_key'`.as('key'))
      .where('organization_id', '=', detector.organizationId)
      .where('detector_id', '=', detector.id)
      .where('time', '>', new Date(Date.now() - (HISTORY_DAYS + 1) * DAY_MS))
      .where(sql<string>`matched_fields->>'travel_key'`, '=', sql<string>`ANY(${result.alerts.map(travelKey)}::text[])`)
      .execute();
  const stored = (await Promise.all([raisedIn('detection_events'), raisedIn('test_detections')])).flat();
  const known = new Set(stored.map((s) => s.key));
  const alerts = result.alerts.filter((a) => !known.has(travelKey(a)));
  if (alerts.length === 0) return [];

  const attack = new Set(attacked.addresses.map((ip) => comparableIp(ip)));
  const logs: SignInLog[] = [];
  const entities: { primary: DetectionEntity; all: DetectionEntity[] }[] = [];
  const addresses: (string | null)[] = [];
  const matches: RecordedMatch[] = alerts.map((alert, i) => {
    const { from, to } = alert;
    // The sign-in that made the pair impossible can be an older, stored one.
    logs.push(
      batch.logs.find((l) => l.id === to.id) ?? {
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

    // One incident per address while it is unexplained, else one per user.
    const about = alert.aboutIp;
    const serious = attacked.user || [from.ip, to.ip].some((ip) => ip && attack.has(comparableIp(ip)!));
    const address = about && !serious && !ipMatcher(detector.config.officeRanges)(about) ? about : null;
    addresses.push(address);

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
      },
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
  return alerts.flatMap((alert, i) => {
    const id = ids[i] ?? testIds[i];
    const address = addresses[i];
    return id
      ? [{ id, alert, address, silent: silent[i], newProposal: address !== null && madeProposals.has(address) }]
      : [];
  });
}

/** Incidents and notices for the new detections. Whatever fails stays for the recovery job. */
async function follow(detector: ActiveDetector, organizationId: string, raised: Raised[]): Promise<void> {
  const loud = raised.filter((r) => !r.silent);
  if (loud.length === 0) return;
  try {
    if (!detector.opensIncident) {
      await tellChannels(detector, organizationId, loud);
      return;
    }
    const outcome = await groupDetections(loud.map((r) => r.id), organizationId);
    if (detector.channelIds.length > 0) {
      const channels = await notificationChannelsService.getEnabledChannelsByIds(detector.channelIds, organizationId);
      for (const incidentId of outcome.opened) {
        if (channels.length > 0) {
          await notificationChannelsService.setIncidentChannels(incidentId, channels.map((c) => c.id));
        }
      }
    }
    await followAddresses(detector, organizationId, loud, new Set(outcome.opened));
    await afterGrouping(organizationId, outcome);
  } catch (error) {
    console.error('[Travel] Detections left for the recovery job:', error);
  }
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

/** For a detector that opens no incident: one message per address, else per alert. */
async function tellChannels(detector: ActiveDetector, organizationId: string, raised: Raised[]): Promise<void> {
  if (detector.channelIds.length === 0) return;
  const organization = await db
    .selectFrom('organizations')
    .select('name')
    .where('id', '=', organizationId)
    .executeTakeFirst();
  const names = await hiddenNames(organizationId, raised.map((r) => r.alert.userKey));
  for (const { id, alert, address, newProposal } of raised) {
    if (address && !newProposal) continue;
    const from = alert.from.place!;
    const to = alert.to.place!;
    // An analyst may have put it in a TLP:RED incident already.
    const held = await restrictedIncident(organizationId, { detectionIds: [id] });
    if (held) {
      const cut = restrictedContext({ id: organizationId, name: organization?.name ?? '' }, held.incidentId);
      await notificationChannelsService.sendToChannels(detector.channelIds, organizationId, cut);
      continue;
    }
    await notificationChannelsService.sendToChannels(detector.channelIds, organizationId, {
      organizationId,
      organizationName: organization?.name ?? '',
      eventType: 'sigma',
      title: withoutNames(`${RULE_TITLE}: user ${alert.userKey}`, names),
      message: `Sign-ins from ${from.city}, ${from.countryCode} and ${to.city}, ${to.countryCode}, ${Math.round(alert.distanceKm)} km apart.`,
      severity: detector.severity,
    });
  }
}
