// Which catalog price a call is billed at. A doubt is no match: the cost shows
// as not set rather than guessed.

import { entryPriceOn, type Catalog, type CatalogEntry, type ModelPrice, type PriceTier } from './catalog.js';

/** The catalog providers behind the OpenTelemetry `gen_ai.provider.name` (and older `gen_ai.system`) values. */
const PROVIDER_ALIASES: Record<string, string[]> = {
  'gcp.gen_ai': ['google', 'google-vertex'],
  'gcp.gemini': ['google'],
  gemini: ['google'],
  'gcp.vertex_ai': ['google-vertex', 'google-vertex-anthropic'],
  vertex_ai: ['google-vertex', 'google-vertex-anthropic'],
  'aws.bedrock': ['amazon-bedrock'],
  'azure.ai.openai': ['azure'],
  'az.ai.openai': ['azure'],
  'azure.ai.inference': ['azure'],
  'az.ai.inference': ['azure'],
  mistral_ai: ['mistral'],
  x_ai: ['xai'],
  moonshot_ai: ['moonshotai'],
};

const FINAL_DATE = /[-@](20\d{2})-?(0[1-9]|1[0-2])-?(0[1-9]|[12]\d|3[01])$/;
const REGION_PREFIX = /^(?:us-gov|us|eu|apac|global|jp|au)\./;
const PROVIDER_PREFIX = /^(?:[^/]+\/|(?:ai21|amazon|anthropic|cohere|deepseek|google|meta|mistral|openai|qwen|writer|xai)\.)/;

/** The spellings of a model name, the most exact first. */
function nameVariants(model: string): string[] {
  const noRegion = model.replace(REGION_PREFIX, '');
  const bare = noRegion.replace(PROVIDER_PREFIX, '');
  const all = [model, noRegion, bare].flatMap((name) => [name, name.replace(FINAL_DATE, '')]);
  return [...new Set(all)].filter((name) => name !== '');
}

export interface MatchedModel {
  /** Null when the providers that could be meant ask different prices that day. */
  priceOn(day: string): ModelPrice | null;
}

const sameTiers = (a: PriceTier[], b: PriceTier[]): boolean =>
  a.length === b.length &&
  a.every((t, i) =>
    t.minInput === b[i].minInput && t.input === b[i].input && t.output === b[i].output &&
    t.cacheRead === b[i].cacheRead && t.cacheWrite === b[i].cacheWrite);

export { sameTiers };

const matched = (entries: CatalogEntry[]): MatchedModel => ({
  priceOn(day) {
    const prices = entries.map((e) => entryPriceOn(e, day)).filter((p) => p !== null);
    if (prices.length === 0 || prices.some((p) => !sameTiers(p.tiers, prices[0].tiers))) return null;
    return prices.find((p) => p.source === 'organization') ?? prices[0];
  },
});

/**
 * The provider and the exact name; then the name without a final date, a region
 * or a provider prefix; then the name alone, if every provider that has it asks
 * the same price.
 */
export function matchModel(provider: string | null, model: string, catalog: Catalog): MatchedModel | null {
  const given = provider ?? '';
  const lower = given.toLowerCase();
  const providers = [...new Set([given, ...(PROVIDER_ALIASES[lower] ?? [lower])])];
  const variants = nameVariants(model);
  for (const name of variants) {
    const found = providers.map((p) => catalog.get(p, name)).filter((e) => e !== undefined);
    if (found.length > 0) return matched(found);
  }
  for (const name of variants) {
    const found = catalog.byModel(name);
    if (found.length > 0) return matched(found);
  }
  return null;
}
