import { sql } from 'kysely';
import { db } from '../../database/connection.js';
import { MAX_ORGANIZATION_BYTES } from './rule-size.js';

/** What the engine loads for the organization: the detections of all its rules, except those of one repository. */
export async function detectionBytes(organizationId: string, exceptRepositoryId: string | null = null): Promise<number> {
  const row = await db
    .selectFrom('sigma_rules')
    .select(sql<string>`COALESCE(sum(octet_length(detection::text)), 0)`.as('bytes'))
    .where('organization_id', '=', organizationId)
    .where(sql<boolean>`(${exceptRepositoryId}::uuid IS NULL OR repository_id IS DISTINCT FROM ${exceptRepositoryId}::uuid)`)
    .executeTakeFirst();
  return Number(row?.bytes ?? 0);
}

export class RulesTooLargeError extends Error {
  readonly statusCode = 409;

  constructor() {
    super(`The rules of this organization take more than ${MAX_ORGANIZATION_BYTES / 2 ** 20} MB together. Delete some of the largest first.`);
    this.name = 'RulesTooLargeError';
  }
}

/** Throws when the rules of the organization would take too much with `adding` bytes more. */
export async function assertRoomForDetections(organizationId: string, adding: number): Promise<void> {
  if ((await detectionBytes(organizationId)) + adding > MAX_ORGANIZATION_BYTES) throw new RulesTooLargeError();
}
