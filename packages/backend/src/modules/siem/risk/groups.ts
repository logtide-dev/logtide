/** Groups of entities: their own threshold, or left out of the score. */
import { db } from '../../../database/connection.js';
import { thresholdFor } from './score.js';
import type { EntityGroup, EntityType } from './types.js';

export interface StoredGroup {
  id: string;
  name: string;
  entityType: EntityType;
  members: string[];
  threshold: number | null;
  excluded: boolean;
}

export interface GroupInput {
  name: string;
  entityType: EntityType;
  members: string[];
  threshold: number | null;
  excluded: boolean;
}

const COLUMNS = ['id', 'name', 'entity_type', 'members', 'threshold', 'excluded'] as const;

const toGroup = (r: {
  id: string;
  name: string;
  entity_type: EntityType;
  members: string[];
  threshold: number | null;
  excluded: boolean;
}): StoredGroup => ({
  id: r.id,
  name: r.name,
  entityType: r.entity_type,
  members: r.members,
  threshold: r.threshold,
  excluded: r.excluded,
});

export async function listGroups(organizationId: string): Promise<StoredGroup[]> {
  const rows = await db
    .selectFrom('entity_groups')
    .select(COLUMNS)
    .where('organization_id', '=', organizationId)
    .orderBy('name')
    .orderBy('id')
    .execute();
  return rows.map(toGroup);
}

const values = (input: GroupInput) => ({
  name: input.name,
  entity_type: input.entityType,
  members: input.members,
  threshold: input.excluded ? null : input.threshold,
  excluded: input.excluded,
});

export async function createGroup(organizationId: string, input: GroupInput, userId: string): Promise<StoredGroup> {
  const row = await db
    .insertInto('entity_groups')
    .values({ organization_id: organizationId, created_by: userId, ...values(input) })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  return toGroup(row);
}

export async function updateGroup(organizationId: string, id: string, input: GroupInput): Promise<StoredGroup | null> {
  const row = await db
    .updateTable('entity_groups')
    .set({ ...values(input), updated_at: new Date() })
    .where('id', '=', id)
    .where('organization_id', '=', organizationId)
    .returning(COLUMNS)
    .executeTakeFirst();
  return row ? toGroup(row) : null;
}

export async function deleteGroup(organizationId: string, id: string): Promise<boolean> {
  const deleted = await db
    .deleteFrom('entity_groups')
    .where('id', '=', id)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  return Number(deleted.numDeletedRows) === 1;
}

export interface Standing {
  threshold: number;
  excluded: boolean;
}

/**
 * Threshold and exclusion of an entity. Values of users and hosts are stored in
 * lowercase, so members are compared that way.
 */
export function standings(groups: StoredGroup[]): (type: EntityType, value: string) => Standing {
  const asMembers = (group: StoredGroup, threshold: number): EntityGroup => ({
    entityType: group.entityType,
    threshold,
    members: group.entityType === 'ip' ? group.members : group.members.map((m) => m.toLowerCase()),
  });
  const thresholds = groups.filter((g) => !g.excluded && g.threshold !== null).map((g) => asMembers(g, g.threshold!));
  // A threshold of 1 only marks a match.
  const excluded = groups.filter((g) => g.excluded).map((g) => asMembers(g, 1));
  return (type, value) => ({
    threshold: thresholdFor(type, value, thresholds),
    excluded: excluded.length > 0 && thresholdFor(type, value, excluded) === 1,
  });
}
