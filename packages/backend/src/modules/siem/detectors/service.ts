/** Detectors and what analysts decide about them. Every query is scoped to the organization. */
import { sql, type Selectable } from 'kysely';
import { db } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import type { DetectorsTable } from '../../../database/types.js';
import { buildLogFilter } from '../../query/build-log-filter.js';
import { forgetDetectors } from './trigger.js';
import { travelConfigSchema, type AddressView, type DetectorView, type KnownPlaceView, type PreviewResult, type TravelConfig } from './types.js';
import { CONFIRMATION_DAYS, evaluateTravel } from './travel/evaluate.js';
import { comparableIp, pairKey, userKey } from './travel/places.js';
import { geoLookup, HISTORY_DAYS } from './travel/service.js';
import { compileMatcher, signInReader, type ExtractedSignIn, type PlaceLookup, type SignInLog } from './travel/signins.js';

const DAY_MS = 86_400_000;
const PAGE = 1_000;
const PREVIEW_LOGS = 50_000;
const PREVIEW_ALERTS = 500;
const LIST_LIMIT = 500;

/** A request that cannot be done; the message is for the user. */
export class DetectorError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = 'DetectorError';
  }
}

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

function view(row: Selectable<DetectorsTable>): DetectorView {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    projectId: row.project_id,
    state: row.state,
    severity: row.severity,
    config: row.config,
    opensIncident: row.opens_incident,
    channelIds: row.channel_ids ?? [],
    lastFiredAt: iso(row.last_fired_at),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

export async function listDetectors(organizationId: string): Promise<DetectorView[]> {
  const rows = await db
    .selectFrom('detectors')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .orderBy('created_at')
    .limit(LIST_LIMIT)
    .execute();
  return rows.map(view);
}

async function rowOf(organizationId: string, id: string) {
  const row = await db
    .selectFrom('detectors')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) throw new DetectorError('Detector not found', 404);
  return row;
}

/** A travel detector of the organization: known places and addresses belong to these. */
async function travelRow(organizationId: string, id: string) {
  const row = await rowOf(organizationId, id);
  if (row.type !== 'impossible_travel') throw new DetectorError('Detector not found', 404);
  return row;
}

export const getDetector = async (organizationId: string, id: string) => view(await rowOf(organizationId, id));

async function checkReferences(organizationId: string, projectId?: string | null, channelIds?: string[]): Promise<void> {
  if (projectId) {
    const project = await db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!project) throw new DetectorError('Project not found', 404);
  }
  if (channelIds?.length) {
    const found = await db
      .selectFrom('notification_channels')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', 'in', channelIds)
      .execute();
    if (found.length !== new Set(channelIds).size) throw new DetectorError('Channel not found', 404);
  }
}

export interface DetectorInput {
  name: string;
  projectId?: string | null;
  severity?: DetectorView['severity'];
  opensIncident?: boolean;
  channelIds?: string[];
  config: TravelConfig;
}

export async function createDetector(
  organizationId: string,
  input: DetectorInput & { state?: 'draft' | 'test' },
  userId: string,
): Promise<DetectorView> {
  await checkReferences(organizationId, input.projectId, input.channelIds);
  const row = await db
    .insertInto('detectors')
    .values({
      organization_id: organizationId,
      project_id: input.projectId ?? null,
      type: 'impossible_travel',
      name: input.name,
      // Never straight to production: a detector is tried before it wakes anybody.
      state: input.state ?? 'test',
      severity: input.severity ?? 'high',
      config: JSON.stringify(input.config),
      opens_incident: input.opensIncident ?? true,
      channel_ids: input.channelIds ?? null,
      email_recipients: null,
      last_fired_at: null,
      created_by: userId,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  forgetDetectors();
  return view(row);
}

export async function updateDetector(
  organizationId: string,
  id: string,
  patch: Partial<DetectorInput> & { state?: DetectorView['state'] },
): Promise<DetectorView> {
  const current = await travelRow(organizationId, id);
  if (patch.state === 'production' && current.state !== 'test' && current.state !== 'production') {
    throw new DetectorError('Put the detector in test before production', 409);
  }
  await checkReferences(organizationId, patch.projectId, patch.channelIds);
  const row = await db
    .updateTable('detectors')
    .set({
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.projectId !== undefined && { project_id: patch.projectId }),
      ...(patch.severity !== undefined && { severity: patch.severity }),
      ...(patch.opensIncident !== undefined && { opens_incident: patch.opensIncident }),
      ...(patch.channelIds !== undefined && { channel_ids: patch.channelIds }),
      ...(patch.config !== undefined && { config: JSON.stringify(patch.config) }),
      ...(patch.state !== undefined && { state: patch.state }),
      updated_at: new Date(),
    })
    .where('organization_id', '=', organizationId)
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  forgetDetectors();
  return view(row);
}

/** Its sign-ins, known places, addresses and exceptions go with it; detections stay. */
export async function deleteDetector(organizationId: string, id: string): Promise<void> {
  await travelRow(organizationId, id);
  await db.deleteFrom('detectors').where('organization_id', '=', organizationId).where('id', '=', id).execute();
  forgetDetectors();
}

// ---------------------------------------------------------------------------
// Known places
// ---------------------------------------------------------------------------

export async function listKnownPlaces(organizationId: string, id: string): Promise<KnownPlaceView[]> {
  await travelRow(organizationId, id);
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
  await travelRow(organizationId, id);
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
  await travelRow(organizationId, id);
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
  await travelRow(organizationId, id);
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
  await travelRow(organizationId, id);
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
  await travelRow(organizationId, id);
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
  await travelRow(organizationId, id);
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

/** What the configuration would have raised. Stores nothing. */
export async function previewTravel(
  organizationId: string,
  input: { projectId?: string | null; config: TravelConfig },
  lookup: PlaceLookup = geoLookup,
): Promise<PreviewResult> {
  await checkReferences(organizationId, input.projectId);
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

  const read = signInReader(config.signIns, lookup);
  const excluded = new Set(config.excludedUsers.map(userKey));
  const byUser = new Map<string, ExtractedSignIn[]>();
  const seen = new Set<string>();
  const to = new Date();
  const from = new Date(to.getTime() - HISTORY_DAYS * DAY_MS);

  for (const source of config.signIns) {
    const { filter } = buildLogFilter({ q: source.query });
    const matches = compileMatcher(source.query);
    let cursor: string | undefined;
    do {
      const page = await reservoir.query({ ...filter, projectId: projects, from, to, limit: PAGE, sortOrder: 'desc', cursor });
      for (const log of page.logs) {
        const entry: SignInLog = {
          id: log.id!,
          service: log.service,
          level: log.level,
          message: log.message,
          metadata: log.metadata,
          time: log.time as never,
        };
        if (seen.has(entry.id) || !matches(entry)) continue;
        seen.add(entry.id);
        result.logs++;
        const found = read(entry, 0);
        if (found === 'no_user') result.unreadable.noUser++;
        else if (found === 'no_place') result.unreadable.noPlace++;
        else if (found && !excluded.has(found.userKey)) {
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
  for (const [user, signIns] of byUser) {
    const evaluated = evaluateTravel({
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
  }
  result.alerts.sort((a, b) => b.to.time.localeCompare(a.to.time));
  result.alerts.length = Math.min(result.alerts.length, PREVIEW_ALERTS);
  return result;
}
