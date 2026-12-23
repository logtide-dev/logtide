/**
 * What members may know of the incidents the risk score of a person opened:
 * that they exist and how many detections they hold, never which ones. The
 * score of a person, and the name behind it, are for owners and admins.
 */
import type { IncidentHistoryEntry, IncidentListItem } from '@logtide/shared';
import { OrganizationsService } from '../organizations/service.js';
import type { EntityDetail } from '../siem/risk/entities.js';
import { allUserRiskIncidents, userRiskIncidents } from '../siem/risk/outgoing.js';
import { IncidentError } from './types.js';

export const PERSON_DETECTIONS_NOTE = 'Its detections name a person. Owners and admins can see them.';

const organizationsService = new OrganizationsService();

/** Read now, so that a former admin is a member at once. */
export const seesPeople = (organizationId: string, userId: string): Promise<boolean> =>
  organizationsService.isOwnerOrAdmin(organizationId, userId);

/** Incidents this person may not connect with their detections; undefined for owners and admins. */
export async function hiddenIncidentsFor(organizationId: string, userId: string): Promise<string[] | undefined> {
  return (await seesPeople(organizationId, userId)) ? undefined : allUserRiskIncidents(organizationId);
}

/** Rows that say which incident they are in, as members read them. */
export async function withoutPersonIncidents<T extends { incidentId: string | null }>(
  organizationId: string,
  rows: T[]
): Promise<T[]> {
  const people = await userRiskIncidents(organizationId, [...new Set(rows.flatMap((r) => r.incidentId ?? []))]);
  if (people.size === 0) return rows;
  return rows.map((r) => (r.incidentId && people.has(r.incidentId) ? { ...r, incidentId: null } : r));
}

/**
 * Incidents as members read them. The addresses and the period of one about a
 * person lead to its detections, and a link between it and an ordinary
 * incident, whose title can name somebody, tells whom it is about.
 */
export async function incidentsForMembers<T extends IncidentListItem>(organizationId: string, incidents: T[]): Promise<T[]> {
  const people = await userRiskIncidents(organizationId, [
    ...new Set(incidents.flatMap((i) => [i.id, i.previousIncidentId ?? [], i.mergedIntoIncidentId ?? []].flat())),
  ]);
  if (people.size === 0) return incidents;
  const known = (id: string | null | undefined) => (id && !people.has(id) ? id : null);
  return incidents.map((i) =>
    people.has(i.id)
      ? {
          ...i,
          ipReputation: null,
          geoData: null,
          timeWindowStart: null,
          timeWindowEnd: null,
          previousIncidentId: null,
          mergedIntoIncidentId: null,
        }
      : { ...i, previousIncidentId: known(i.previousIncidentId), mergedIntoIncidentId: known(i.mergedIntoIncidentId) }
  );
}

/** Where the metadata of a history entry names another incident. */
const LINKS = ['previousIncidentId', 'fromIncidentId', 'absorbedIncidentId', 'incidentId', 'toIncidentId'] as const;

/**
 * The history as members read it: without what the score of a person added or
 * crossed, and without the entries that tie an incident about a person to
 * another one.
 */
export async function historyForMembers(
  organizationId: string,
  incidentId: string,
  history: IncidentHistoryEntry[]
): Promise<IncidentHistoryEntry[]> {
  const linksOf = (h: IncidentHistoryEntry) =>
    LINKS.map((key) => h.metadata?.[key]).filter((id): id is string => typeof id === 'string');
  const people = await userRiskIncidents(organizationId, [...new Set([incidentId, ...history.flatMap(linksOf)])]);
  return history.flatMap((h) => {
    const byScoreOfUser = h.metadata?.reason === 'risk_score' && h.metadata.entityType === 'user';
    if (byScoreOfUser && h.action !== 'created') return [];
    const links = linksOf(h);
    if (links.length === 0 || ![incidentId, ...links].some((id) => people.has(id))) return [h];
    // That it was created, or labelled, stays.
    if (h.action !== 'created' && h.action !== 'tlp_change') return [];
    const metadata = Object.fromEntries(
      Object.entries(h.metadata!).filter(([key]) => key !== 'from' && !(LINKS as readonly string[]).includes(key))
    );
    return [{ ...h, metadata }];
  });
}

/** The page of an address or host as members read it. */
export async function entityForMembers(organizationId: string, entity: EntityDetail): Promise<EntityDetail> {
  const people = await userRiskIncidents(organizationId, [
    ...new Set([...entity.incidents.map((i) => i.id), ...entity.contributions.flatMap((c) => c.incidentId ?? [])]),
  ]);
  if (people.size === 0) return entity;
  const inOne = (c: EntityDetail['contributions'][number]) => c.incidentId !== null && people.has(c.incidentId);
  const points = entity.contributions.filter(inOne).reduce((sum, c) => sum + c.points, 0);
  return {
    ...entity,
    incidents: entity.incidents.filter((i) => !people.has(i.id)),
    contributions: entity.contributions.map((c) => (inOne(c) ? { ...c, incidentId: null } : c)),
    pointsElsewhere: Math.max(0, entity.pointsElsewhere - points),
  };
}

/** An error for a member, without the incidents about people it would point to. */
export async function errorForMembers(organizationId: string, incidentId: string | null, error: IncidentError): Promise<IncidentError> {
  const { mergedIntoIncidentId, conflictingIncident } = error.details as {
    mergedIntoIncidentId?: string;
    conflictingIncident?: { id: string };
  };
  const other = mergedIntoIncidentId ?? conflictingIncident?.id;
  if (!other) return error;
  const people = await userRiskIncidents(organizationId, incidentId ? [incidentId, other] : [other]);
  return people.size === 0 ? error : new IncidentError(error.code, error.message);
}

/** Refuses a change that would show a member which detections an incident about a person holds. */
export async function assertNotAboutPerson(organizationId: string, incidentIds: string[]): Promise<void> {
  if ((await userRiskIncidents(organizationId, incidentIds)).size > 0) throw adminsOnly();
}

export const adminsOnly = () =>
  new IncidentError('admins_only', 'The detections of an incident about a user account can be moved by owners and admins only');
