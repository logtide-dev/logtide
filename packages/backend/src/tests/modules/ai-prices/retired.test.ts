import { describe, expect, it, vi } from 'vitest';

// Reading the shipped files must not touch the database.
vi.mock('../../../database/index.js', () => ({ db: {} }));

import { bundledPrices, retiredPrices } from '../../../modules/ai-prices/bundled.js';
import { buildCatalog } from '../../../modules/ai-prices/catalog.js';
import { matchModel } from '../../../modules/ai-prices/match.js';

const catalog = buildCatalog({ bundled: bundledPrices(), downloaded: [], organization: [] });

describe('prices of models the list stopped carrying', () => {
  it('costs a call to claude-sonnet-4-5, dated or not', () => {
    for (const model of ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']) {
      expect(matchModel('anthropic', model, catalog)?.priceOn('2026-12-22')?.tiers).toEqual([
        { minInput: 0, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      ]);
    }
  });

  it.each([
    ['anthropic', 'claude-opus-4-1', 15, 75],
    ['google', 'gemini-2.0-flash', 0.1, 0.4],
    ['openai', 'o1-mini', 1.1, 4.4],
    ['xai', 'grok-3', 3, 15],
    ['deepseek', 'deepseek-chat', 0.14, 0.28],
  ])('costs a call to %s %s', (provider, model, input, output) => {
    expect(matchModel(provider, model, catalog)?.priceOn('2026-12-22')?.tiers[0]).toMatchObject({ input, output });
  });

  it('names each model once', () => {
    const names = bundledPrices().map((r) => `${r.provider} ${r.model}`);
    expect(new Set(names).size).toBe(names.length);
    expect(retiredPrices().length).toBeGreaterThan(0);
  });
});
