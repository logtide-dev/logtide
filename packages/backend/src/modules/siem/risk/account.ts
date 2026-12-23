/**
 * Whom a risk incident is about. The name of an account is written nowhere on
 * its incident: it is read from the key of the score, for owners and admins
 * only, and goes away with that key when the score of users is turned off.
 */
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { IncidentRiskAccount } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { riskKey } from '../grouping/key.js';
import type { EntityRef } from './history.js';

const USER_KEY = riskKey('user', '');

/** Entity names are not written in the history: a user's is deleted with their score. */
export const marker = (entity: EntityRef) =>
  createHash('sha256').update(riskKey(entity.type, entity.value)).digest('hex');

/** A value masking replaced by its hash is not shown raw. */
export function nameOf(entity: EntityRef): string {
  const hashed = /^\[HASH:([0-9a-f]+)\]$/.exec(entity.value);
  return hashed ? `hidden value ${hashed[1].slice(0, 8)}` : entity.value;
}

/** Where the pages show what made the score. */
export function entityPath(entity: EntityRef, projectId: string | null): string {
  const params = new URLSearchParams({ type: entity.type, value: entity.value });
  if (projectId) params.set('projectId', projectId);
  return `/dashboard/security/entities/detail?${params}`;
}

/**
 * The account of each of these incidents that the score of a user opened, also
 * after a merge moved its key. Callers decide who may see it.
 */
export async function riskAccounts(
  organizationId: string,
  incidentIds: string[]
): Promise<Map<string, IncidentRiskAccount>> {
  const found = new Map<string, IncidentRiskAccount>();
  if (incidentIds.length === 0) return found;
  const opened = await db
    .selectFrom('incident_history as h')
    .innerJoin('incidents as i', 'i.id', 'h.incident_id')
    .select(['i.id', 'i.project_id', sql<string>`h.metadata ->> 'riskCrossed'`.as('marker')])
    .where('i.organization_id', '=', organizationId)
    .where('i.id', 'in', incidentIds)
    .where('h.action', '=', 'created')
    .where(sql<boolean>`h.metadata ->> 'reason' = 'risk_score' AND h.metadata ->> 'entityType' = 'user'`)
    .where(sql<boolean>`h.metadata ->> 'riskCrossed' IS NOT NULL`)
    .execute();
  if (opened.length === 0) return found;

  const hash = sql<string>`encode(sha256(convert_to(grouping_key, 'UTF8')), 'hex')`;
  const keys = await db
    .selectFrom('incident_grouping_keys')
    .select(['grouping_key', hash.as('marker')])
    .distinct()
    .where('organization_id', '=', organizationId)
    .where('grouping_key', 'like', `${USER_KEY}%`)
    .where(sql<boolean>`${hash} = ANY(${[...new Set(opened.map((o) => o.marker))]}::text[])`)
    .execute();
  const values = new Map(keys.map((k) => [k.marker, k.grouping_key.slice(USER_KEY.length)]));
  for (const { id, project_id: projectId, marker: mark } of opened) {
    const value = values.get(mark);
    if (value === undefined) continue;
    // Of a very long name the key holds only a hash.
    const long = /^sha256:([0-9a-f]{64})$/.exec(value);
    const entity: EntityRef = { type: 'user', value };
    found.set(
      id,
      long ? { name: `long name ${long[1].slice(0, 8)}`, path: null } : { name: nameOf(entity), path: entityPath(entity, projectId) }
    );
  }
  return found;
}
