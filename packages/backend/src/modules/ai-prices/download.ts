// The daily download of the public price list. It sends nothing, and a list
// that cannot be trusted leaves the prices as they are.

import { config } from '../../config/index.js';
import { db } from '../../database/index.js';
import { safeFetch } from '../../utils/ssrf-guard.js';
import { bundledPrices } from './bundled.js';
import { thresholdsOf, type PriceRow } from './catalog.js';
import { sameTiers } from './match.js';
import { PRICE_LIST_URL, reduceModelsDev, type ListedPrice } from './models-dev.js';
import { resetPriceCache, toPriceRow, utcDay } from './service.js';

/** The list is about 7 MB today. */
export const MAX_LIST_BYTES = 30 * 1024 * 1024;
/** A list with fewer priced models than this is cut short or has changed shape. */
export const MIN_LISTED_MODELS = 500;
/** Distinct context sizes the list may bring: the storage takes a bounded number. */
export const MAX_LISTED_THRESHOLDS = 100;
const TIMEOUT_MS = 60_000;
const INSERT_BATCH = 500;

export type DownloadResult = { status: 'disabled' } | { status: 'failed'; reason: string } | { status: 'ok'; changed: number };

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const guardedFetch: Fetcher = (url, init) => safeFetch(url, init, { allowPrivate: false, maxRedirects: 3 });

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
    const before = current.get(JSON.stringify([row.provider, row.model]))?.tiers[0];
    if (!before || before.input === 0) continue;
    known++;
    const ratio = row.tiers[0].input / before.input;
    if (ratio >= 10 || ratio <= 0.1) moved++;
  }
  return known > 0 && moved * 2 > known;
}

/** Stores the prices that differ from the current public ones, from today. */
async function store(listed: ListedPrice[]): Promise<number> {
  const bundled = bundledPrices();
  return db.transaction().execute(async (trx) => {
    const rows = await trx.selectFrom('ai_prices').select(['provider', 'model', 'valid_from', 'tiers']).orderBy('valid_from').execute();
    const keyOf = (r: { provider: string; model: string }) => JSON.stringify([r.provider, r.model]);
    const shipped = new Map(bundled.map((r) => [keyOf(r), r]));
    const downloaded = new Map(rows.map(toPriceRow).map((r) => [keyOf(r), r]));
    const current = new Map([...shipped, ...downloaded]);
    if (looksRescaled(listed, current)) throw new Error('Most prices changed by ten times or more');

    const today = utcDay(new Date());
    const yesterday = utcDay(new Date(Date.now() - 86_400_000));
    const inserts: PriceRow[] = [];
    let changed = 0;
    for (const price of listed) {
      const key = keyOf(price);
      const before = current.get(key);
      if (before && sameTiers(before.tiers, price.tiers)) continue;
      changed++;
      // The first change of a shipped price keeps the old one for the days before it.
      const base = shipped.get(key);
      if (base && !downloaded.has(key)) inserts.push({ ...base, validFrom: base.validFrom < yesterday ? base.validFrom : yesterday });
      inserts.push({ provider: price.provider, model: price.model, validFrom: today, tiers: price.tiers });
    }
    for (let i = 0; i < inserts.length; i += INSERT_BATCH) {
      await trx
        .insertInto('ai_prices')
        .values(inserts.slice(i, i + INSERT_BATCH).map((r) => ({
          provider: r.provider,
          model: r.model,
          valid_from: r.validFrom,
          tiers: JSON.stringify(r.tiers),
        })))
        .onConflict((oc) => oc.columns(['provider', 'model', 'valid_from']).doUpdateSet((eb) => ({ tiers: eb.ref('excluded.tiers') })))
        .execute();
    }
    return changed;
  });
}

export async function downloadPrices(fetcher: Fetcher = guardedFetch): Promise<DownloadResult> {
  if (!config.AI_PRICES_DOWNLOAD_ENABLED) return { status: 'disabled' };
  try {
    const response = await fetcher(PRICE_LIST_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The price list answered ${response.status}`);
    // A list that names a model twice (the same name after `@default`) would insert twice.
    const listed = [...new Map(reduceModelsDev(JSON.parse(await readCapped(response))).map((p) => [JSON.stringify([p.provider, p.model]), p])).values()];
    if (listed.length < MIN_LISTED_MODELS) throw new Error(`The price list has only ${listed.length} priced models`);
    if (thresholdsOf(listed.map((p) => ({ ...p, validFrom: '' }))).length > MAX_LISTED_THRESHOLDS) {
      throw new Error('The price list has too many context sizes');
    }
    const changed = await store(listed);
    if (changed > 0) resetPriceCache();
    return { status: 'ok', changed };
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : String(error) };
  }
}
