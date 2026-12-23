// The history of the public prices. Each release records its shipped prices
// once, so that an upgrade never changes what past calls cost.

import { sql, type Transaction } from 'kysely';
import { db } from '../../database/index.js';
import type { Database } from '../../database/types.js';
import { bundledPrices } from './bundled.js';
import type { PriceRow } from './catalog.js';
import { sameTiers } from './match.js';
import { day, resetPriceCache } from './service.js';

const INSERT_BATCH = 500;

export interface HistoryRow extends PriceRow {
  source: 'bundled' | 'downloaded';
  missed: number;
  missedOn: string | null;
}

export const priceKey = (r: { provider: string; model: string }): string => JSON.stringify([r.provider, r.model]);

/** One writer of the history at a time, over every process. */
export async function lockHistory(trx: Transaction<Database>): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtext('ai-prices'))`.execute(trx);
}

/** The last row of every model. */
export async function latestPrices(trx: Transaction<Database>): Promise<Map<string, HistoryRow>> {
  const rows = await trx
    .selectFrom('ai_prices')
    .distinctOn(['provider', 'model'])
    .select(['provider', 'model', 'valid_from', 'tiers', 'source', 'missed', 'missed_on'])
    .orderBy('provider')
    .orderBy('model')
    .orderBy('valid_from', 'desc')
    .execute();
  return new Map(
    rows.map((r) => [
      priceKey(r),
      {
        provider: r.provider,
        model: r.model,
        validFrom: day(r.valid_from),
        tiers: r.tiers,
        source: r.source,
        missed: r.missed,
        missedOn: r.missed_on === null ? null : day(r.missed_on),
      },
    ]),
  );
}

/** Writes rows; one already there for the same day is replaced, unless `keep`. */
export async function writePrices(
  trx: Transaction<Database>,
  rows: Array<PriceRow & { source: 'bundled' | 'downloaded' }>,
  keep = false,
): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    await trx
      .insertInto('ai_prices')
      .values(rows.slice(i, i + INSERT_BATCH).map((r) => ({
        provider: r.provider,
        model: r.model,
        valid_from: r.validFrom,
        tiers: JSON.stringify(r.tiers),
        source: r.source,
      })))
      .onConflict((oc) => {
        const target = oc.columns(['provider', 'model', 'valid_from']);
        return keep
          ? target.doNothing()
          : target.doUpdateSet((eb) => ({ tiers: eb.ref('excluded.tiers'), source: eb.ref('excluded.source'), missed: 0, missed_on: null }));
      })
      .execute();
  }
}

/** Adds the shipped prices that are new: no row for the model, or newer than its last one and different. */
export async function addShippedPrices(trx: Transaction<Database>, shipped: PriceRow[]): Promise<number> {
  const latest = await latestPrices(trx);
  const added = shipped.filter((price) => {
    const before = latest.get(priceKey(price));
    return !before || (price.validFrom > before.validFrom && !sameTiers(before.tiers, price.tiers));
  });
  await writePrices(trx, added.map((r) => ({ ...r, source: 'bundled' as const })), true);
  return added.length;
}

/** Run when a process starts: safe with several of them at once. */
export async function recordShippedPrices(shipped: PriceRow[] = bundledPrices()): Promise<void> {
  const added = await db.transaction().execute(async (trx) => {
    await lockHistory(trx);
    return addShippedPrices(trx, shipped);
  });
  if (added > 0) resetPriceCache();
}
