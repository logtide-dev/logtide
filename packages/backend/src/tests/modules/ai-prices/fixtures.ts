import type { SpanTokenUsage } from '@logtide/reservoir';
import type { PriceRow, PriceTier } from '../../../modules/ai-prices/catalog.js';

export const tier = (input: number, output: number, extra: Partial<PriceTier> = {}): PriceTier => ({
  minInput: 0, input, output, cacheRead: null, cacheWrite: null, ...extra,
});

export const price = (
  provider: string,
  model: string,
  tiers: PriceTier[] | PriceTier,
  validFrom = '2026-01-01',
): PriceRow => ({ provider, model, validFrom, tiers: Array.isArray(tiers) ? tiers : [tiers] });

export const usage = (over: Partial<SpanTokenUsage> = {}): SpanTokenUsage => ({
  conversationId: 'c', projectId: 'p1', traceId: null, model: 'gpt-4o', provider: 'openai', day: '2026-06-15', contextBand: 0,
  calls: 1, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  hasUnpricedTokens: false, callsWithoutUsage: 0, cacheOutsideInput: false,
  ...over,
});
