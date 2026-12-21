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
  tiers: PriceTier[];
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
  /** The input sizes at which some price changes, ascending. */
  thresholds: number[];
}

const byDay = (a: PriceRow, b: PriceRow): number => (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0);

export const catalogKey = (provider: string, model: string): string => `${provider}\u0000${model}`;

export function thresholdsOf(rows: Iterable<PriceRow>): number[] {
  const out = new Set<number>();
  for (const row of rows) for (const t of row.tiers) if (t.minInput > 0) out.add(t.minInput);
  return [...out].sort((a, b) => a - b);
}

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
    thresholds: thresholdsOf([...sources.bundled, ...sources.downloaded, ...sources.organization]),
  };
}

const startedBy = (rows: PriceRow[], day: string): PriceRow | undefined => rows.filter((r) => r.validFrom <= day).at(-1);

/**
 * The price of an entry on a day: the last organization price started by then;
 * else the public one (downloaded before bundled), whose first price also
 * covers the days before it; else the first organization price.
 */
export function entryPriceOn(entry: CatalogEntry, day: string): ModelPrice | null {
  const own = startedBy(entry.organization, day);
  if (own) return { ...own, source: 'organization' };
  if (entry.downloaded.length > 0) return { ...(startedBy(entry.downloaded, day) ?? entry.downloaded[0]), source: 'downloaded' };
  if (entry.bundled) return { ...entry.bundled, source: 'bundled' };
  return entry.organization.length > 0 ? { ...entry.organization[0], source: 'organization' } : null;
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
    thresholds: [...new Set([...base.thresholds, ...own.thresholds])].sort((a, b) => a - b),
  };
}
