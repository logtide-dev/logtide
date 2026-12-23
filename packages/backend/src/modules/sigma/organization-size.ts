import { sql } from 'kysely';
import { db } from '../../database/connection.js';
import { MAX_ORGANIZATION_BYTES, MAX_ORGANIZATION_TEXT_BYTES } from './rule-size.js';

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

/** The text of the rules of the organization, off or dropped by their source included, except for these. */
export async function ruleTextBytes(organizationId: string, except: string[] = []): Promise<number> {
  const row = await db
    .selectFrom('sigma_rules')
    .select(sql<string>`COALESCE(sum(octet_length(raw_yaml)), 0)`.as('bytes'))
    .where('organization_id', '=', organizationId)
    .where(sql<boolean>`id <> ALL(${except}::uuid[])`)
    .executeTakeFirst();
  return Number(row?.bytes ?? 0);
}

/** Bytes over the limits the rules of the organization, except for these, would be with this much more. 0 when they fit. */
export async function missingRoom(
  organizationId: string, adding: { loaded: number; text: number }, except: string[] = []
): Promise<number> {
  const [loaded, text] = await Promise.all([loadedRuleBytes(organizationId, except), ruleTextBytes(organizationId, except)]);
  return Math.max(0, loaded + adding.loaded - MAX_ORGANIZATION_BYTES, text + adding.text - MAX_ORGANIZATION_TEXT_BYTES);
}

export class RulesTooLargeError extends Error {
  readonly statusCode = 409;

  constructor() {
    super(`The rules of this organization take more than ${MAX_ORGANIZATION_BYTES / 2 ** 20} MB together. Delete some of the largest first.`);
    this.name = 'RulesTooLargeError';
  }
}

/** Throws when the rules of the organization would take too much with these bytes more, loaded and of text. */
export async function assertRoomForRuleBytes(organizationId: string, loaded: number, text = 0): Promise<void> {
  if ((await missingRoom(organizationId, { loaded, text })) > 0) throw new RulesTooLargeError();
}
