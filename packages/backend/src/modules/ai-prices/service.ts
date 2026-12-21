// The prices a request is costed with, and what the settings page does with them.

import { SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS, billedTokens, isBilledCall, modelOf, providerOf, type SpanModel } from '@logtide/reservoir';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { bundledPrices } from './bundled.js';
import {
  buildCatalog,
  thresholdsOf,
  withOrganization,
  type Catalog,
  type ModelPrice,
  type PriceRow,
  type PriceTier,
} from './catalog.js';
import { costOf, priceLookup, type Cost, type PriceLookup } from './cost.js';
import { matchModel } from './match.js';

/** How long the downloaded prices are kept in memory: the worker writes them, the API reads them. */
const PUBLIC_CACHE_MS = 5 * 60_000;
/** Distinct context sizes one organization may set, so its costs can always be computed. */
export const MAX_ORGANIZATION_THRESHOLDS = 50;
/** Prices one organization may set. */
export const MAX_ORGANIZATION_PRICES = 1000;

export class PriceLimitError extends Error {}

export const utcDay = (date: Date): string => date.toISOString().slice(0, 10);

/** A `date` column as `YYYY-MM-DD`: pg gives local midnight of that day. */
export const day = (value: Date | string): string => {
  if (typeof value === 'string') return value.slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
};

type StoredRow = { provider: string; model: string; valid_from: Date | string; tiers: PriceTier[]; source?: 'bundled' | 'downloaded' };

export const toPriceRow = (r: StoredRow): PriceRow => ({
  provider: r.provider,
  model: r.model,
  validFrom: day(r.valid_from),
  tiers: r.tiers,
  ...(r.source ? { source: r.source } : {}),
});

let publicCache: { catalog: Catalog; at: number } | null = null;

export function resetPriceCache(): void {
  publicCache = null;
}

async function publicCatalog(): Promise<Catalog> {
  if (publicCache && Date.now() - publicCache.at < PUBLIC_CACHE_MS) return publicCache.catalog;
  const rows = await db.selectFrom('ai_prices').select(['provider', 'model', 'valid_from', 'tiers', 'source']).execute();
  const catalog = buildCatalog({ bundled: bundledPrices(), downloaded: rows.map(toPriceRow), organization: [] });
  publicCache = { catalog, at: Date.now() };
  return catalog;
}

async function organizationRows(organizationIds: string[]): Promise<Map<string, PriceRow[]>> {
  const rows = await db
    .selectFrom('ai_price_overrides')
    .select(['organization_id', 'provider', 'model', 'valid_from', 'tiers'])
    .where('organization_id', 'in', organizationIds)
    .execute();
  const out = new Map<string, PriceRow[]>(organizationIds.map((id) => [id, []]));
  for (const row of rows) out.get(row.organization_id)!.push(toPriceRow(row));
  return out;
}

/** The prices for the calls of these projects between two days, each priced with its own organization's. */
export async function priceLookupFor(projectIds: string[], range: { from: Date; to: Date }): Promise<PriceLookup> {
  const projects = await db
    .selectFrom('projects')
    .select(['id', 'organization_id'])
    // tenant-scope-ok: the projects the caller already authorized, read for their organization
    .where('id', 'in', projectIds)
    .execute();
  const organizationIds = [...new Set(projects.map((p) => p.organization_id))];
  const base = await publicCatalog();
  const own = organizationIds.length > 0 ? await organizationRows(organizationIds) : new Map<string, PriceRow[]>();
  const catalogs = new Map(organizationIds.map((id) => [id, withOrganization(base, own.get(id) ?? [])]));
  const organizationOf = new Map(projects.map((p) => [p.id, p.organization_id]));
  // Only the sizes of prices in force in those days: history never fills the storage's limit.
  const [from, to] = [utcDay(range.from), utcDay(range.to)];
  const used = catalogs.size > 0 ? [...catalogs.values()] : [base];
  const thresholds = [...new Set(used.flatMap((c) => c.thresholdsBetween(from, to)))].sort((a, b) => a - b);
  return priceLookup((projectId) => catalogs.get(organizationOf.get(projectId) ?? '') ?? base, thresholds);
}

/** What the cost of one span needs of it. */
export interface PricedSpan {
  projectId: string;
  spanId: string;
  time: Date | string;
  attributes: Record<string, unknown> | null | undefined;
}

/** The cost of each span that is a model call or an embedding; the others are left out. */
export async function spanCosts(spans: PricedSpan[]): Promise<Map<string, Cost>> {
  const billed = spans.filter((s) => isBilledCall(s.attributes));
  if (billed.length === 0) return new Map();
  const times = billed.map((s) => new Date(s.time).getTime());
  const prices = await priceLookupFor([...new Set(billed.map((s) => s.projectId))], {
    from: new Date(times.reduce((a, b) => Math.min(a, b))),
    to: new Date(times.reduce((a, b) => Math.max(a, b))),
  });
  return new Map(
    billed.map((span) => {
      const { contextInput, missingUsage, ...tokens } = billedTokens(span.attributes);
      const usage = {
        ...tokens,
        conversationId: '',
        projectId: span.projectId,
        traceId: null,
        model: modelOf(span.attributes),
        provider: providerOf(span.attributes),
        day: utcDay(new Date(span.time)),
        contextBand: prices.thresholds.filter((t) => contextInput > t).length,
        calls: 1,
        callsWithoutUsage: missingUsage ? 1 : 0,
      };
      return [span.spanId, costOf([usage], prices)];
    }),
  );
}

export interface ModelPriceView {
  /** '' when the calls name no provider. */
  provider: string;
  model: string;
  /** Calls in the last 7 days. */
  calls: number;
  /** The price applied today; null when not set. */
  price: Pick<ModelPrice, 'source' | 'validFrom' | 'tiers'> | null;
  /** The organization set a price of its own for this exact provider and model. */
  custom: boolean;
}

/** How long the models seen are kept: the read covers a week of spans and can take seconds. */
const SEEN_CACHE_MS = 5 * 60_000;
const seenCache = new Map<string, { at: number; models: SpanModel[] }>();

async function modelsSeen(organizationId: string, projectIds: string[], now: Date): Promise<SpanModel[]> {
  // A project added or removed is read at once.
  const key = `${organizationId}:${[...projectIds].sort().join(',')}`;
  const cached = seenCache.get(key);
  if (cached && now.getTime() - cached.at < SEEN_CACHE_MS) return cached.models;
  const models = await reservoir.getSpanModels({
    projectId: projectIds,
    from: new Date(now.getTime() - SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS),
    to: now,
  });
  for (const [other, entry] of seenCache) if (now.getTime() - entry.at >= SEEN_CACHE_MS) seenCache.delete(other);
  seenCache.set(key, { at: now.getTime(), models });
  return models;
}

export interface ModelPriceList {
  models: ModelPriceView[];
  /** The models called could not be read from the spans: only those with a price of the organization are listed. */
  seenUnavailable: boolean;
}

export async function listModelPrices(organizationId: string): Promise<ModelPriceList> {
  const projects = await db
    .selectFrom('projects')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .execute();
  const now = new Date();
  let seenUnavailable = false;
  let seen: SpanModel[] = [];
  if (projects.length > 0) {
    try {
      seen = await modelsSeen(organizationId, projects.map((p) => p.id), now);
    } catch (error) {
      console.warn('[AI prices] The models seen could not be read:', (error as Error).message);
      seenUnavailable = true;
    }
  }
  const own = (await organizationRows([organizationId])).get(organizationId)!;
  const catalog = withOrganization(await publicCatalog(), own);
  const today = utcDay(now);
  const models = new Map<string, ModelPriceView>();
  const add = (provider: string, model: string, calls: number) => {
    const key = JSON.stringify([provider, model]);
    const known = models.get(key);
    if (known) {
      known.calls += calls;
      return;
    }
    const price = matchModel(provider || null, model, catalog)?.priceOn(today) ?? null;
    models.set(key, {
      provider,
      model,
      calls,
      price: price && { source: price.source, validFrom: price.validFrom, tiers: price.tiers },
      custom: own.some((r) => r.provider === provider && r.model === model),
    });
  };
  for (const m of seen) add(m.provider ?? '', m.model, m.calls);
  for (const r of own) add(r.provider, r.model, 0);
  const sorted = [...models.values()].sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model) || a.provider.localeCompare(b.provider));
  return { models: sorted, seenUnavailable };
}

export async function setOrganizationPrice(organizationId: string, userId: string, row: PriceRow): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('ai_price_overrides')
      .values({
        organization_id: organizationId,
        provider: row.provider,
        model: row.model,
        valid_from: row.validFrom,
        tiers: JSON.stringify(row.tiers),
        updated_by: userId,
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(['organization_id', 'provider', 'model', 'valid_from']).doUpdateSet({
          tiers: JSON.stringify(row.tiers),
          updated_by: userId,
          updated_at: new Date(),
        }))
      .execute();
    const all = await trx
      .selectFrom('ai_price_overrides')
      .select(['provider', 'model', 'valid_from', 'tiers'])
      .where('organization_id', '=', organizationId)
      .execute();
    if (all.length > MAX_ORGANIZATION_PRICES || thresholdsOf(all.map(toPriceRow)).length > MAX_ORGANIZATION_THRESHOLDS) {
      throw new PriceLimitError('Too many prices or context sizes for this organization');
    }
  });
}

/** Removes every price the organization set for a model: the public one applies again. */
export async function removeOrganizationPrice(organizationId: string, provider: string, model: string): Promise<boolean> {
  const result = await db
    .deleteFrom('ai_price_overrides')
    .where('organization_id', '=', organizationId)
    .where('provider', '=', provider)
    .where('model', '=', model)
    .executeTakeFirst();
  return Number(result.numDeletedRows) > 0;
}
