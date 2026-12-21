/**
 * One registry lookup per domain, shared by every monitor of it and by every
 * worker, so registry limits are not multiplied by the number of monitors.
 */
import type { Kysely, Selectable } from 'kysely';
import type { Database, DomainExpiryLookupsTable } from '../../../database/types.js';
import type { ExpiryLookup, RegistryClient } from './resolve.js';

export interface ReadDate {
  expiresAt: Date;
  source: 'rdap' | 'whois';
  readAt: Date;
}

export interface SharedLookup {
  lookup: ExpiryLookup;
  /** Last date ever read from the registry, also while it does not answer. */
  lastKnown: ReadDate | null;
}

/** Just under the shortest check interval, so a monitor never gets its own last answer back. */
const FRESH_MS = 6 * 3600_000 - 5 * 60_000;
const RETRY_MS = 3600_000;
const MAX_RETRY_MS = 24 * 3600_000;
/** Far longer than a lookup may take (LOOKUP_DEADLINE_MS), so nobody else starts the same one. */
export const CLAIM_MS = 2 * 60_000;

type Row = Selectable<DomainExpiryLookupsTable>;

const inflight = new Map<string, Promise<SharedLookup | null>>();

function fromRow(row: Row): SharedLookup {
  const lastKnown: ReadDate | null =
    row.expires_at && row.read_at && row.source
      ? { expiresAt: row.expires_at, source: row.source as ReadDate['source'], readAt: row.read_at }
      : null;
  const lookup: ExpiryLookup =
    row.reason === null && lastKnown
      ? { ok: true, expiresAt: lastKnown.expiresAt, source: lastKnown.source }
      : {
          ok: false,
          reason: (row.reason ?? 'unavailable') as Extract<ExpiryLookup, { ok: false }>['reason'],
        };
  return { lookup, lastKnown };
}

/**
 * When to ask the registry again. A read made before the expiry says nothing
 * once that instant has passed (registries renew on it), so it ends there.
 */
function nextAttempt(lookup: ExpiryLookup, failures: number, now: Date): Date {
  const t = now.getTime();
  if (!lookup.ok && lookup.reason === 'unavailable') {
    return new Date(t + Math.min(RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS));
  }
  let next = t + FRESH_MS;
  if (lookup.ok && lookup.expiresAt.getTime() > t) next = Math.min(next, Math.max(lookup.expiresAt.getTime(), t + 60_000));
  return new Date(next);
}

async function refresh(
  db: Kysely<Database>,
  client: RegistryClient,
  domain: string,
  now: Date
): Promise<SharedLookup | null> {
  const read = () =>
    db.selectFrom('domain_expiry_lookups').selectAll().where('domain', '=', domain).executeTakeFirst();
  const fresh = (row: Row | undefined) => row?.attempted_at && row.next_attempt_at > now;

  const row = await read();
  if (fresh(row)) return fromRow(row!);

  const claimed = await db
    .insertInto('domain_expiry_lookups')
    .values({ domain, next_attempt_at: now, claimed_until: new Date(now.getTime() + CLAIM_MS) })
    .onConflict((oc) =>
      oc
        .column('domain')
        .doUpdateSet({ claimed_until: new Date(now.getTime() + CLAIM_MS) })
        .where('domain_expiry_lookups.next_attempt_at', '<=', now)
        .where((eb) =>
          eb.or([
            eb('domain_expiry_lookups.claimed_until', 'is', null),
            eb('domain_expiry_lookups.claimed_until', '<', now),
          ])
        )
    )
    .returning('domain')
    .executeTakeFirst();
  if (!claimed) {
    // Another worker is asking right now (or just did).
    const current = await read();
    return fresh(current) ? fromRow(current!) : null;
  }

  const lookup = await client.lookup(domain, now);
  const failures = !lookup.ok && lookup.reason === 'unavailable' ? (row?.failures ?? 0) + 1 : 0;
  const saved = await db
    .updateTable('domain_expiry_lookups')
    .set({
      reason: lookup.ok ? null : lookup.reason,
      ...(lookup.ok && { expires_at: lookup.expiresAt, source: lookup.source, read_at: now }),
      attempted_at: now,
      failures,
      next_attempt_at: nextAttempt(lookup, failures, now),
      claimed_until: null,
    })
    .where('domain', '=', domain)
    .returningAll()
    .executeTakeFirstOrThrow();
  return fromRow(saved);
}

/** null: another worker holds the lookup; try again on the next run. */
export function sharedLookup(
  db: Kysely<Database>,
  client: RegistryClient,
  domain: string,
  now: Date
): Promise<SharedLookup | null> {
  let pending = inflight.get(domain);
  if (!pending) {
    pending = refresh(db, client, domain, now).finally(() => inflight.delete(domain));
    inflight.set(domain, pending);
  }
  return pending;
}
