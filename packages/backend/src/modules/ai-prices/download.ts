// The daily download of the public price list. It sends nothing, and a list
// that cannot be trusted leaves the prices as they are.

import { config } from '../../config/index.js';
import { sql } from 'kysely';
import { db } from '../../database/index.js';
import { safeFetch } from '../../utils/ssrf-guard.js';
import { bundledPrices, retiredPrices } from './bundled.js';
import { thresholdsOf, type PriceRow } from './catalog.js';
import { sameTiers } from './match.js';
import { addShippedPrices, latestPrices, lockHistory, priceKey, writePrices, type HistoryRow } from './history.js';
import { PRICE_LIST_URL, reduceModelsDev, type ListedPrice, type PriceList } from './models-dev.js';
import { resetPriceCache, utcDay } from './service.js';

/** The list is about 7 MB today. */
export const MAX_LIST_BYTES = 30 * 1024 * 1024;
/** A list with fewer priced models than this is cut short or has changed shape. */
export const MIN_LISTED_MODELS = 500;
/** Distinct context sizes the list may bring: the storage takes a bounded number. */
export const MAX_LISTED_THRESHOLDS = 100;
const TIMEOUT_MS = 60_000;

export type DownloadResult = { status: 'disabled' } | { status: 'failed'; reason: string } | { status: 'ok'; changed: number };

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const guardedFetch: Fetcher = (url, init) => safeFetch(url, init, { allowPrivate: false, maxRedirects: 3, httpsOnly: true });

async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('The price list is empty');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_LIST_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('The price list is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Whether most of the prices already known moved by a factor of ten or more: a change of unit, not of price. */
function looksRescaled(listed: ListedPrice[], current: Map<string, PriceRow>): boolean {
  let known = 0;
  let moved = 0;
  for (const row of listed) {
    const before = current.get(priceKey(row))?.tiers[0];
    if (!before || before.input === 0) continue;
    known++;
    const ratio = row.tiers[0].input / before.input;
    if (ratio >= 10 || ratio <= 0.1) moved++;
  }
  return known > 0 && moved * 2 > known;
}

/** Downloads in a row, on different days, that must lack a model before its price is withdrawn. */
const DOWNLOADS_TO_WITHDRAW = 3;

const previousDay = (date: string): string => utcDay(new Date(Date.parse(date) - 86_400_000));

/** Stores what differs from the current public prices, from today; returns how many models changed. */
async function store(list: PriceList, shipped: PriceRow[], today: string): Promise<number> {
  return db.transaction().execute(async (trx) => {
    await lockHistory(trx);
    await addShippedPrices(trx, shipped);
    const current = await latestPrices(trx);
    if (looksRescaled(list.prices, current)) throw new Error('Most prices changed by ten times or more');

    const writes: Array<PriceRow & { source: 'bundled' | 'downloaded' }> = [];
    const seenAgain: HistoryRow[] = [];
    const missedOnce: HistoryRow[] = [];
    let changed = 0;
    const set = (price: ListedPrice) => {
      changed++;
      const before = current.get(priceKey(price));
      // A price shipped today and changed today: the shipped one stays for the days before.
      if (before?.source === 'bundled' && before.validFrom === today) writes.push({ ...before, validFrom: previousDay(today) });
      writes.push({ provider: price.provider, model: price.model, validFrom: today, tiers: price.tiers, source: 'downloaded' });
    };

    const listed = new Set<string>();
    for (const price of list.prices) {
      listed.add(priceKey(price));
      const before = current.get(priceKey(price));
      if (!before || !sameTiers(before.tiers, price.tiers)) set(price);
      else if (before.missed > 0) seenAgain.push(before);
    }

    const priced = [...current.values()].filter((r) => r.tiers.length > 0);
    const unpriced = new Set(list.unpriced.map(priceKey));
    const kept = new Set(retiredPrices().map(priceKey));
    const gone = priced.filter((r) => !listed.has(priceKey(r)) && !kept.has(priceKey(r)));
    if (gone.length * 2 > priced.length) throw new Error('Most priced models are missing from the list');
    for (const row of gone) {
      // Listed without a price is the list's word; not listed may be a fault of one download.
      const missed = row.missedOn === today ? row.missed : row.missed + 1;
      if (unpriced.has(priceKey(row)) || missed >= DOWNLOADS_TO_WITHDRAW) set({ ...row, tiers: [] });
      else if (missed !== row.missed) missedOnce.push({ ...row, missed });
    }

    await writePrices(trx, writes);
    const mark = (row: HistoryRow, missed: number, missedOn: string | null) =>
      trx
        .updateTable('ai_prices')
        .set({ missed, missed_on: missedOn })
        .where('provider', '=', row.provider)
        .where('model', '=', row.model)
        .where(sql<boolean>`valid_from = ${row.validFrom}::date`)
        .execute();
    for (const row of seenAgain) await mark(row, 0, null);
    for (const row of missedOnce) await mark(row, row.missed, today);
    return changed;
  });
}

export async function downloadPrices(
  fetcher: Fetcher = guardedFetch,
  { shipped = bundledPrices(), today = utcDay(new Date()) }: { shipped?: PriceRow[]; today?: string } = {},
): Promise<DownloadResult> {
  if (!config.AI_PRICES_DOWNLOAD_ENABLED) return { status: 'disabled' };
  try {
    const response = await fetcher(PRICE_LIST_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The price list answered ${response.status}`);
    const read = reduceModelsDev(JSON.parse(await readCapped(response)));
    // A list that names a model twice (the same name after `@default`) would write it twice.
    const prices = [...new Map(read.prices.map((p) => [priceKey(p), p])).values()];
    if (prices.length < MIN_LISTED_MODELS) throw new Error(`The price list has only ${prices.length} priced models`);
    if (thresholdsOf(prices.map((p) => ({ ...p, validFrom: '' }))).length > MAX_LISTED_THRESHOLDS) {
      throw new Error('The price list has too many context sizes');
    }
    const changed = await store({ prices, unpriced: read.unpriced }, shipped, today);
    if (changed > 0) resetPriceCache();
    return { status: 'ok', changed };
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}
