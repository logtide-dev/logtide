// Which catalog price a call is billed at. A doubt is no match: the cost shows
// as not set rather than guessed.

import { publicHistory, startedBy, type Catalog, type CatalogEntry, type ModelPrice, type PriceTier } from './catalog.js';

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

/** Runtimes that run models on the user's machines: a cloud price of the same name is not theirs. */
const LOCAL_RUNTIMES = new Set([
  'ollama', 'ollama_chat', 'vllm', 'hosted_vllm', 'lmstudio', 'lm_studio', 'lm-studio', 'llama.cpp', 'llamacpp', 'llama_cpp',
  'localai', 'llamafile', 'koboldcpp', 'gpt4all', 'text-generation-webui',
]);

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
  /** Null when no price is set for that day, or the providers that could be meant ask different ones. */
  priceOn(day: string): ModelPrice | null;
}

const sameTiers = (a: PriceTier[], b: PriceTier[]): boolean =>
  a.length === b.length &&
  a.every((t, i) =>
    t.minInput === b[i].minInput && t.input === b[i].input && t.output === b[i].output &&
    t.cacheRead === b[i].cacheRead && t.cacheWrite === b[i].cacheWrite);

export { sameTiers };

/** The public price of an entry on a day; its first price also covers the days before it. */
function publicPriceOn(entry: CatalogEntry, day: string): ModelPrice | null {
  const history = publicHistory(entry);
  const row = startedBy(history, day) ?? history[0];
  return row && row.tiers.length > 0 ? { ...row, source: row.source ?? 'downloaded' } : null;
}

const hasPublic = (entry: CatalogEntry): boolean => publicHistory(entry).length > 0;

/**
 * The entries whose public prices a call could be billed at: the provider and
 * the exact name; then the name without a final date, a region or a provider
 * prefix; then the name alone.
 */
function publicEntries(providers: string[], names: string[], byName: boolean, catalog: Catalog): CatalogEntry[] {
  for (const name of names) {
    const found = providers.map((p) => catalog.get(p, name)).filter((e) => e !== undefined && hasPublic(e)) as CatalogEntry[];
    if (found.length > 0) return found;
  }
  if (!byName) return [];
  for (const name of names) {
    const found = catalog.byModel(name).filter(hasPublic);
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * The price of a call. One the organization set wins over any public one, from
 * its date: under the provider the call reports, then under no provider, the
 * exact name first. Else the public price, which every candidate must agree on.
 * A local runtime never takes a price by the name of the model alone.
 */
export function matchModel(provider: string | null, model: string, catalog: Catalog): MatchedModel | null {
  const given = provider ?? '';
  const lower = given.toLowerCase();
  const providers = [...new Set([given, lower, ...(PROVIDER_ALIASES[lower] ?? [])])];
  const names = nameVariants(model);
  // What the organization typed may differ from what the spans say in case only: the exact spelling first.
  const ownOf = (p: string, name: string): CatalogEntry[] =>
    catalog
      .byModel(name)
      .filter((e) => e.organization.length > 0 && e.provider.toLowerCase() === p.toLowerCase())
      .sort((a, b) => Number(b.provider === p) - Number(a.provider === p));
  const own = [...new Set([...providers, ''])].flatMap((p) => names.flatMap((name) => ownOf(p, name)));
  const local = LOCAL_RUNTIMES.has(lower) || LOCAL_RUNTIMES.has(model.split('/')[0].toLowerCase());
  const shared = publicEntries(providers, names, !local, catalog);
  if (own.length === 0 && shared.length === 0) return null;

  return {
    priceOn(day) {
      for (const entry of own) {
        const row = startedBy(entry.organization, day);
        if (row) return { ...row, source: 'organization' };
      }
      // A model the list does not price that day is not one of those that must agree.
      const prices = shared.map((e) => publicPriceOn(e, day)).filter((p) => p !== null);
      if (prices.length > 0) return prices.every((p) => sameTiers(p.tiers, prices[0].tiers)) ? prices[0] : null;
      // Never priced by the list: the first price of the organization covers the days before it.
      return shared.length === 0 && own.length > 0 ? { ...own[0].organization[0], source: 'organization' } : null;
    },
  };
}
