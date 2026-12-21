// Reads the public price list of https://models.dev (MIT) and keeps only what
// the cost needs. Anything unexpected refuses the whole file.

import type { PriceRow, PriceTier } from './catalog.js';

export const PRICE_LIST_URL = 'https://models.dev/api.json';

/** USD per million tokens above which a price is not credible. */
export const MAX_PRICE = 5000;
const MAX_NAME = 200;
const MAX_TIERS = 8;
const MAX_CONTEXT_SIZE = 1_000_000_000;

export type ListedPrice = Omit<PriceRow, 'validFrom'>;

const object = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  return value as Record<string, unknown>;
};

const price = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_PRICE) {
    throw new Error(`${what} is not a price`);
  }
  return value;
};

const optionalPrice = (value: unknown, what: string): number | null => (value === undefined ? null : price(value, what));

/** The tier, or null when it lacks the input or the output price. */
function tierOf(cost: Record<string, unknown>, minInput: number, what: string): PriceTier | null {
  const input = optionalPrice(cost.input, what);
  const output = optionalPrice(cost.output, what);
  const cacheRead = optionalPrice(cost.cache_read, what);
  const cacheWrite = optionalPrice(cost.cache_write, what);
  return input === null || output === null ? null : { minInput, input, output, cacheRead, cacheWrite };
}

/** The tiers of a model, or null when its price cannot be known. */
function tiersOf(cost: Record<string, unknown>, what: string): PriceTier[] | null {
  const base = tierOf(cost, 0, what);
  // Both at zero is how the list writes subscriptions and unknown prices: not a free model to bill at 0.
  if (!base || (base.input === 0 && base.output === 0)) return null;
  if (cost.tiers === undefined) return [base];
  if (!Array.isArray(cost.tiers) || cost.tiers.length > MAX_TIERS) throw new Error(`${what} has unreadable tiers`);
  const tiers = [base];
  for (const raw of cost.tiers) {
    const entry = object(raw, what);
    const { type, size } = object(entry.tier, what);
    // A price that changes on something else cannot be applied: the model stays unpriced.
    if (type !== 'context') return null;
    if (!Number.isSafeInteger(size) || (size as number) <= 0 || (size as number) > MAX_CONTEXT_SIZE) {
      throw new Error(`${what} has a bad tier size`);
    }
    const tier = tierOf(entry, size as number, what);
    if (!tier) return null;
    tiers.push(tier);
  }
  return tiers.sort((a, b) => a.minInput - b.minInput);
}

export interface PriceList {
  prices: ListedPrice[];
  /** Listed with no price that can be applied. */
  unpriced: Array<Pick<PriceRow, 'provider' | 'model'>>;
}

export function reduceModelsDev(data: unknown): PriceList {
  const out: PriceList = { prices: [], unpriced: [] };
  for (const [provider, rawProvider] of Object.entries(object(data, 'The price list'))) {
    const models = object(object(rawProvider, provider).models, `${provider} models`);
    for (const [id, rawModel] of Object.entries(models)) {
      const what = `${provider}/${id.slice(0, MAX_NAME)}`;
      if (provider.length > MAX_NAME || id.length > MAX_NAME) throw new Error(`${what} has a name too long`);
      const { cost } = object(rawModel, what);
      const tiers = cost === undefined ? null : tiersOf(object(cost, what), what);
      // Vertex lists `name@default` for what its calls report as `name`.
      const model = id.endsWith('@default') && !(id.slice(0, -8) in models) ? id.slice(0, -8) : id;
      if (tiers) out.prices.push({ provider, model, tiers });
      else out.unpriced.push({ provider, model });
    }
  }
  return out;
}
