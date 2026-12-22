/** What analysts decide about a travel detector, and its trial. Every query is scoped to the organization. */
import { sql } from 'kysely';
import { db } from '../../../../database/connection.js';
import { reservoir } from '../../../../database/reservoir.js';
import { buildLogFilter } from '../../../query/build-log-filter.js';
import { DetectorError } from '../types.js';
import { travelConfigSchema, type AddressView, type KnownPlaceView, type PreviewResult, type TravelConfig } from './config.js';
import { CONFIRMATION_DAYS, evaluateTravelInTurns } from './evaluate.js';
import { comparableIp, pairKey, userKey } from './places.js';
import { geoLookup, HISTORY_DAYS } from './service.js';
import { signInReader, type ExtractedSignIn, type PlaceLookup, type SignInLog } from './signins.js';

const DAY_MS = 86_400_000;
const PAGE = 1_000;
const PREVIEW_LOGS = 50_000;
const PREVIEW_ALERTS = 500;
const LIST_LIMIT = 500;

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

/** Known places and addresses belong to travel detectors only. */
async function travelDetector(organizationId: string, id: string): Promise<void> {
  const found = await db
    .selectFrom('detectors')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('id', '=', id)
    .where('type', '=', 'impossible_travel')
    .executeTakeFirst();
  if (!found) throw new DetectorError('Detector not found', 404);
}

// ---------------------------------------------------------------------------
// Known places
// ---------------------------------------------------------------------------

export async function listKnownPlaces(organizationId: string, id: string): Promise<KnownPlaceView[]> {
  await travelDetector(organizationId, id);
  const rows = await db
    .selectFrom('detector_known_places')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', id)
    .where((eb) =>
      eb.or([
        eb('status', '=', 'confirmed'),
        eb.and([eb('last_alerted_at', 'is', null), eb(sql<number>`cardinality(seen_days)`, '>=', 3)]),
      ]),
    )
    .orderBy('updated_at', 'desc')
    .limit(LIST_LIMIT)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    userKey: r.user_key,
    places: [r.place_a, r.place_b],
    status: r.status === 'confirmed' ? 'confirmed' : 'proposed',
    seenDays: (r.seen_days as (Date | string)[]).map((d) => (typeof d === 'string' ? d : d.toLocaleDateString('en-CA'))),
    confirmedBy: r.confirmed_by,
    confirmedAt: r.status === 'confirmed' ? iso(r.updated_at) : null,
    expiresAt: iso(r.expires_at),
  }));
}

export async function confirmPlace(
  organizationId: string,
  id: string,
  input: { userKey: string; places: [string, string]; expiresInDays?: number },
  userId: string,
): Promise<{ id: string; expiresAt: string }> {
  await travelDetector(organizationId, id);
  const [place_a, place_b] = pairKey(input.places[0].toLowerCase(), input.places[1].toLowerCase()).split('~');
  const now = new Date();
  const decided = {
    status: 'confirmed' as const,
    confirmed_by: userId,
    expires_at: new Date(now.getTime() + (input.expiresInDays ?? CONFIRMATION_DAYS) * DAY_MS),
    updated_at: now,
  };
  const row = await db
    .insertInto('detector_known_places')
    .values({
      organization_id: organizationId,
      detector_id: id,
      user_key: userKey(input.userKey),
      place_a,
      place_b,
      last_alerted_at: null,
      ...decided,
    })
    .onConflict((oc) => oc.columns(['detector_id', 'user_key', 'place_a', 'place_b']).doUpdateSet(decided))
    .returning('id')
    .executeTakeFirstOrThrow();
  return { id: row.id, expiresAt: decided.expires_at.toISOString() };
}

/** Takes the confirmation back; that the pair alerted once is still remembered. */
export async function removeConfirmation(organizationId: string, id: string, placeId: string): Promise<void> {
  await travelDetector(organizationId, id);
  const result = await db
    .updateTable('detector_known_places')
    .set({ status: 'seen', confirmed_by: null, expires_at: null, updated_at: new Date() })
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', id)
    .where('id', '=', placeId)
    .where('status', '=', 'confirmed')
    .executeTakeFirst();
  if (!Number(result.numUpdatedRows)) throw new DetectorError('Known place not found', 404);
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

export async function listAddresses(organizationId: string, id: string): Promise<AddressView[]> {
  await travelDetector(organizationId, id);
  const rows = await db
    .selectFrom('detector_addresses')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', id)
    .orderBy('proposed_at', 'desc')
    .limit(LIST_LIMIT)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    ip: r.ip,
    status: r.status,
    users: r.users,
    incidentId: r.incident_id,
    proposedAt: iso(r.proposed_at)!,
    decidedBy: r.decided_by,
    decidedAt: iso(r.decided_at),
  }));
}

/** Office: a real place, still compared. VPN or proxy: ignored. Attack: always loud. */
export async function decideAddress(
  organizationId: string,
  id: string,
  input: { ip: string; status: 'office' | 'vpn' | 'attack' },
  userId: string,
): Promise<void> {
  await travelDetector(organizationId, id);
  const ip = comparableIp(input.ip);
  if (!ip) throw new DetectorError('Not an IP address');
  const decided = { status: input.status, decided_by: userId, decided_at: new Date() };
  await db
    .insertInto('detector_addresses')
    .values({
      organization_id: organizationId,
      detector_id: id,
      ip,
      incident_id: null,
      last_notice_at: null,
      ...decided,
    })
    .onConflict((oc) => oc.columns(['detector_id', 'ip']).doUpdateSet(decided))
    .execute();
}

/** Dismisses a proposal or takes a decision back: the next alert proposes it again. */
export async function removeAddress(organizationId: string, id: string, addressId: string): Promise<string> {
  await travelDetector(organizationId, id);
  const row = await db
    .deleteFrom('detector_addresses')
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', id)
    .where('id', '=', addressId)
    .returning('ip')
    .executeTakeFirst();
  if (!row) throw new DetectorError('Address not found', 404);
  return row.ip;
}

/** Removes what the detector keeps about one person. Detections follow the retention of the organization. */
export async function eraseUser(organizationId: string, id: string, user: string): Promise<{ signIns: number; places: number }> {
  await travelDetector(organizationId, id);
  const key = userKey(user);
  const logins = await db
    .deleteFrom('detector_logins')
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', id)
    .where('user_key', '=', key)
    .executeTakeFirst();
  const places = await db
    .deleteFrom('detector_known_places')
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', id)
    .where('user_key', '=', key)
    .executeTakeFirst();
  return { signIns: Number(logins.numDeletedRows), places: Number(places.numDeletedRows) };
}

// ---------------------------------------------------------------------------
// Try on the last 30 days
// ---------------------------------------------------------------------------

/** Organizations with a trial running: one at a time each, so that one cannot take the memory or the thread. */
const running = new Set<string>();

/** What the configuration would have raised. Stores nothing. */
export async function previewTravel(
  organizationId: string,
  input: { projectId?: string | null; config: TravelConfig },
  lookup: PlaceLookup = geoLookup,
): Promise<PreviewResult> {
  if (running.has(organizationId)) throw new DetectorError('A preview is already running, wait for it', 409);
  running.add(organizationId);
  try {
    return await tryTravel(organizationId, input, lookup);
  } finally {
    running.delete(organizationId);
  }
}

async function tryTravel(
  organizationId: string,
  input: { projectId?: string | null; config: TravelConfig },
  lookup: PlaceLookup,
): Promise<PreviewResult> {
  const config = travelConfigSchema.parse(input.config);
  let projects = input.projectId ? [input.projectId] : [];
  if (!input.projectId) {
    const rows = await db
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .execute();
    projects = rows.map((r) => r.id);
  }

  const result: PreviewResult = {
    logs: 0,
    signIns: 0,
    users: 0,
    alerts: [],
    truncated: false,
    unreadable: { noUser: 0, noPlace: 0 },
  };
  if (projects.length === 0) return result;

  const excluded = new Set(config.excludedUsers.map(userKey));
  const byUser = new Map<string, ExtractedSignIn[]>();
  const seen = new Set<string>();
  const to = new Date();
  const from = new Date(to.getTime() - HISTORY_DAYS * DAY_MS);

  for (const source of config.signIns) {
    const { filter } = buildLogFilter({ q: source.query });
    const readPage = signInReader([source], lookup);
    let cursor: string | undefined;
    do {
      const page = await reservoir.query({ ...filter, projectId: projects, from, to, limit: PAGE, sortOrder: 'desc', cursor });
      const entries: SignInLog[] = page.logs
        .filter((log) => !seen.has(log.id!))
        .map((log) => ({
          id: log.id!,
          service: log.service,
          level: log.level,
          message: log.message,
          metadata: log.metadata,
          time: log.time as never,
        }));
      const read = await readPage(entries);
      for (let i = 0; i < entries.length; i++) {
        const found = read[i];
        if (found === null) continue;
        seen.add(entries[i].id);
        result.logs++;
        if (found === 'no_user') result.unreadable.noUser++;
        else if (found === 'no_place') result.unreadable.noPlace++;
        else if (!excluded.has(found.userKey)) {
          result.signIns++;
          byUser.set(found.userKey, [...(byUser.get(found.userKey) ?? []), found]);
        }
      }
      cursor = page.hasMore ? page.nextCursor : undefined;
      if (cursor && result.logs >= PREVIEW_LOGS) {
        result.truncated = true;
        cursor = undefined;
      }
    } while (cursor);
  }

  result.users = byUser.size;
  const newestFirst = () => {
    result.alerts.sort((a, b) => b.to.time.localeCompare(a.to.time));
    result.alerts.length = Math.min(result.alerts.length, PREVIEW_ALERTS);
  };
  for (const [user, signIns] of byUser) {
    // Also between users: many small accounts must not hold the thread either.
    await new Promise((resolve) => setImmediate(resolve));
    const evaluated = await evaluateTravelInTurns({
      userKey: user,
      signIns: signIns.map((s) => ({ id: s.logId, ip: s.ip, at: s.at, recordedAt: to, place: s.place })),
      fresh: signIns.map((s) => s.logId),
      ipUses: [],
      confirmedPairs: [],
      alertedPairs: [],
      excludedUsers: [],
      pendingAddresses: [],
      attackAddresses: [],
      userAttacked: false,
      settings: {
        maxSpeedKmh: config.maxSpeedKmh,
        minDistanceKm: config.minDistanceKm,
        vpnRanges: config.vpnRanges,
        officeRanges: config.officeRanges,
      },
    });
    for (const alert of evaluated.alerts) {
      const side = (s: typeof alert.from) => ({
        place: `${s.place!.city}, ${s.place!.countryCode}`,
        ip: s.ip,
        time: s.at.toISOString(),
      });
      result.alerts.push({
        userKey: user,
        day: alert.day,
        from: side(alert.from),
        to: side(alert.to),
        distanceKm: Math.round(alert.distanceKm),
        speedKmh: alert.speedKmh === null ? null : Math.round(alert.speedKmh),
      });
    }
    // An account left partly out makes the answer partial.
    result.truncated ||= evaluated.crowded;
    if (result.alerts.length > 2 * PREVIEW_ALERTS) newestFirst();
  }
  newestFirst();
  return result;
}

export async function forgetProposals(organizationId: string, id: string): Promise<void> {
  await db
    .deleteFrom('detector_addresses')
    .where('organization_id', '=', organizationId)
    .where('detector_id', '=', id)
    .where('status', '=', 'pending')
    .execute();
}

/** What waits for an analyst, by detector. */
export async function waitingProposals(organizationId: string, ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const addresses = await db
    .selectFrom('detector_addresses')
    .select(['detector_id', sql<number>`count(*)::int`.as('n')])
    .where('organization_id', '=', organizationId)
    .where('detector_id', 'in', ids)
    .where('status', '=', 'pending')
    .groupBy('detector_id')
    .execute();
  const places = await db
    .selectFrom('detector_known_places')
    .select(['detector_id', sql<number>`count(*)::int`.as('n')])
    .where('organization_id', '=', organizationId)
    .where('detector_id', 'in', ids)
    .where('status', '!=', 'confirmed')
    .where('last_alerted_at', 'is', null)
    .where(sql<number>`cardinality(seen_days)`, '>=', 3)
    .groupBy('detector_id')
    .execute();
  return new Map(
    ids.map((id) => [
      id,
      {
        proposedAddresses: addresses.find((a) => a.detector_id === id)?.n ?? 0,
        proposedPlaces: places.find((p) => p.detector_id === id)?.n ?? 0,
      },
    ]),
  );
}
