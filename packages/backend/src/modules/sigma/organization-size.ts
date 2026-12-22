import { sql } from 'kysely';
import { db } from '../../database/connection.js';
import { MAX_ORGANIZATION_BYTES } from './rule-size.js';

/** What the engine loads for the rules of the organization, except for these. */
export async function loadedRuleBytes(organizationId: string, except: string[] = []): Promise<number> {
  const row = await db
    .selectFrom('sigma_rules')
    .select(
      sql<string>`COALESCE(sum(
        octet_length(detection::text) + octet_length(logsource::text) + octet_length(title)
        + COALESCE(octet_length(description), 0) + COALESCE(octet_length(tags::text), 0)
      ), 0)`.as('bytes')
    )
    .where('organization_id', '=', organizationId)
    .where(sql<boolean>`id <> ALL(${except}::uuid[])`)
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
export async function assertRoomForRuleBytes(organizationId: string, adding: number): Promise<void> {
  if ((await loadedRuleBytes(organizationId)) + adding > MAX_ORGANIZATION_BYTES) throw new RulesTooLargeError();
}
