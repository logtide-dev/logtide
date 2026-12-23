// The prices of AI models, from three sources: what the organization set, what
// was downloaded and what ships with the release. USD per million tokens.

export interface PriceTier {
  /** The tier applies to a call whose input tokens exceed this; 0 is the base price. */
  minInput: number;
  input: number;
  output: number;
  /** Null when the model has no price of its own for them: they cost as input. */
  cacheRead: number | null;
  cacheWrite: number | null;
}

export type PriceSource = 'organization' | 'downloaded' | 'bundled';

/** A price of one source, as stored. `provider` is '' when the calls name none. */
export interface PriceRow {
  provider: string;
  model: string;
  /** First UTC day it applies, `YYYY-MM-DD`. */
  validFrom: string;
  /** Empty: from this day the public list has no price for the model. */
  tiers: PriceTier[];
  /** Of a stored public row: where it came from. */
  source?: PriceSource;
}

export interface ModelPrice extends PriceRow {
  source: PriceSource;
}

/** Every price of one provider and model, each list by ascending `validFrom`. */
export interface CatalogEntry {
  provider: string;
  model: string;
  organization: PriceRow[];
  downloaded: PriceRow[];
  bundled: PriceRow | null;
}

export interface Catalog {
  get(provider: string, model: string): CatalogEntry | undefined;
  /** The entries of a model name under any provider. */
  byModel(model: string): CatalogEntry[];
  /**
   * The input sizes at which some price valid between the two days changes,
   * ascending; without days, of every price.
   */
  thresholdsBetween(fromDay?: string, toDay?: string): number[];
}

const byDay = (a: PriceRow, b: PriceRow): number => (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0);

export const catalogKey = (provider: string, model: string): string => `${provider}\u0000${model}`;

export function thresholdsOf(rows: Iterable<PriceRow>): number[] {
  const out = new Set<number>();
  for (const row of rows) for (const t of row.tiers) if (t.minInput > 0) out.add(t.minInput);
  return [...out].sort((a, b) => a - b);
}

const ascending = (sizes: Iterable<number>): number[] => [...new Set(sizes)].sort((a, b) => a - b);

/** The last price started by the day. */
export const startedBy = (rows: PriceRow[], day: string): PriceRow | undefined => rows.filter((r) => r.validFrom <= day).at(-1);

/**
 * The public prices of an entry in time: the stored ones, then the shipped one
 * when it is newer than all of them (or there are none).
 */
export function publicHistory(entry: CatalogEntry): PriceRow[] {
  const stored = entry.downloaded;
  const shipped = entry.bundled;
  if (!shipped || (stored.length > 0 && shipped.validFrom <= stored[stored.length - 1].validFrom)) return stored;
  return [...stored, { ...shipped, source: 'bundled' }];
}

/** The rows that price some day of the range: the one in force at its start and those starting inside it. */
function inForce(rows: PriceRow[], fromDay: string, toDay: string): PriceRow[] {
  if (rows.length === 0) return rows;
  return [startedBy(rows, fromDay) ?? rows[0], ...rows.filter((r) => r.validFrom > fromDay && r.validFrom <= toDay)];
}

const entryThresholds = (entry: CatalogEntry, fromDay: string, toDay: string): number[] =>
  thresholdsOf([...inForce(publicHistory(entry), fromDay, toDay), ...inForce(entry.organization, fromDay, toDay)]);

const FIRST_DAY = '0000-01-01';
const LAST_DAY = '9999-12-31';

export function buildCatalog(sources: { bundled: PriceRow[]; downloaded: PriceRow[]; organization: PriceRow[] }): Catalog {
  const entries = new Map<string, CatalogEntry>();
  const names = new Map<string, CatalogEntry[]>();
  const entry = (row: PriceRow): CatalogEntry => {
    const key = catalogKey(row.provider, row.model);
    let found = entries.get(key);
    if (!found) {
      found = { provider: row.provider, model: row.model, organization: [], downloaded: [], bundled: null };
      entries.set(key, found);
      const list = names.get(row.model);
      if (list) list.push(found);
      else names.set(row.model, [found]);
    }
    return found;
  };
  for (const row of sources.bundled) entry(row).bundled = row;
  for (const row of [...sources.downloaded].sort(byDay)) entry(row).downloaded.push(row);
  for (const row of [...sources.organization].sort(byDay)) entry(row).organization.push(row);
  return {
    get: (provider, model) => entries.get(catalogKey(provider, model)),
    byModel: (model) => names.get(model) ?? [],
    thresholdsBetween(fromDay, toDay) {
      // Without days, every row counts, also those a later one replaced before today.
      if (fromDay === undefined) return thresholdsOf([...sources.downloaded, ...sources.organization, ...sources.bundled]);
      const out: number[] = [];
      for (const e of entries.values()) out.push(...entryThresholds(e, fromDay ?? FIRST_DAY, toDay ?? LAST_DAY));
      return ascending(out);
    },
  };
}

/** `base` with the prices one organization set on top. */
export function withOrganization(base: Catalog, organization: PriceRow[]): Catalog {
  if (organization.length === 0) return base;
  const own = buildCatalog({ bundled: [], downloaded: [], organization });
  const merged = (provider: string, model: string): CatalogEntry | undefined => {
    const mine = own.get(provider, model);
    const shared = base.get(provider, model);
    return mine && shared ? { ...shared, organization: mine.organization } : (mine ?? shared);
  };
  return {
    get: merged,
    byModel: (model) => {
      const providers = new Set([...base.byModel(model), ...own.byModel(model)].map((e) => e.provider));
      return [...providers].map((provider) => merged(provider, model)!);
    },
    thresholdsBetween: (fromDay, toDay) =>
      ascending([...base.thresholdsBetween(fromDay, toDay), ...own.thresholdsBetween(fromDay, toDay)]),
  };
}
