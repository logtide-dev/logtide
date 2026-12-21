import type { SpanTokenUsage } from '@logtide/reservoir';
import type { Catalog, ModelPrice } from './catalog.js';
import { matchModel, type MatchedModel } from './match.js';

export interface Cost {
  /** Null when nothing could be priced: an unknown cost is never zero. */
  usd: number | null;
  /** The real cost is higher than `usd`: the flags below say why. */
  partial: boolean;
  /** Models with calls and no price. */
  missingModels: string[];
  /** Calls reported reasoning or audio tokens, whose own price is not applied. */
  unpricedTokens: boolean;
  /** Calls carried no token counts. */
  missingUsage: boolean;
}

export const UNKNOWN_MODEL = 'unknown model';

export interface PriceLookup {
  /** The thresholds the context bands of the usage were counted with. */
  thresholds: number[];
  priceFor(usage: Pick<SpanTokenUsage, 'projectId' | 'provider' | 'model' | 'day'>): ModelPrice | null;
}

/** Looks prices up in the catalog of each project's organization; `thresholds` are those of all of them. */
export function priceLookup(catalogOf: (projectId: string) => Catalog, thresholds: number[]): PriceLookup {
  const known = new Map<Catalog, Map<string, MatchedModel | null>>();
  return {
    thresholds,
    priceFor({ projectId, provider, model, day }) {
      if (model === null) return null;
      const catalog = catalogOf(projectId);
      let cache = known.get(catalog);
      if (!cache) known.set(catalog, (cache = new Map()));
      const key = JSON.stringify([provider, model]);
      let match = cache.get(key);
      if (match === undefined) cache.set(key, (match = matchModel(provider, model, catalog)));
      return match?.priceOn(day) ?? null;
    },
  };
}

export function costOf(usage: SpanTokenUsage[], prices: PriceLookup): Cost {
  let usd = 0;
  let priced = false;
  let unpricedTokens = false;
  let missingUsage = false;
  const missing = new Set<string>();
  for (const u of usage) {
    if (u.hasUnpricedTokens) unpricedTokens = true;
    if (u.callsWithoutUsage > 0) missingUsage = true;
    const price = prices.priceFor(u);
    if (!price) {
      missing.add(u.model ?? UNKNOWN_MODEL);
      continue;
    }
    // Calls in band b exceed thresholds[b - 1], so every tier starting at or below it applies.
    const reached = u.contextBand === 0 ? 0 : prices.thresholds[u.contextBand - 1];
    const tier = price.tiers.filter((t) => t.minInput <= reached).at(-1);
    if (!tier) {
      missing.add(u.model ?? UNKNOWN_MODEL);
      continue;
    }
    // Rows with no counts at all say nothing about the cost.
    if (u.callsWithoutUsage >= u.calls && u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens === 0) continue;
    priced = true;
    usd +=
      (u.inputTokens * tier.input +
        u.outputTokens * tier.output +
        u.cacheReadTokens * (tier.cacheRead ?? tier.input) +
        u.cacheWriteTokens * (tier.cacheWrite ?? tier.input)) /
      1_000_000;
  }
  return {
    usd: priced ? usd : null,
    partial: missing.size > 0 || unpricedTokens || missingUsage,
    missingModels: [...missing],
    unpricedTokens,
    missingUsage,
  };
}
