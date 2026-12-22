import { describe, expect, it } from 'vitest';
import { reduceModelsDev } from '../../../modules/ai-prices/models-dev.js';

const model = (cost: unknown) => ({ id: 'm', cost });
const payload = (cost: unknown, extra: Record<string, unknown> = {}) => ({ openai: { id: 'openai', models: { m: model(cost), ...extra } } });

describe('reading a models.dev file', () => {
  it('keeps only the prices and the context tiers', () => {
    const { prices: rows } = reduceModelsDev(
      payload({
        input: 2.5, output: 10, cache_read: 1.25, input_audio: 40,
        tiers: [{ input: 5, output: 15, cache_write: 6, tier: { type: 'context', size: 272000 } }],
      }),
    );
    expect(rows).toEqual([
      {
        provider: 'openai', model: 'm',
        tiers: [
          { minInput: 0, input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: null },
          { minInput: 272000, input: 5, output: 15, cacheRead: null, cacheWrite: 6 },
        ],
      },
    ]);
  });

  it('treats no price, half a price and a price of nothing as unknown', () => {
    expect(reduceModelsDev(payload(undefined)).prices).toEqual([]);
    expect(reduceModelsDev(payload({ input: 1 })).prices).toEqual([]);
    expect(reduceModelsDev(payload({ input: 0, output: 0 })).prices).toEqual([]);
    // An embedding costs input only.
    expect(reduceModelsDev(payload({ input: 0.1, output: 0 })).prices).toHaveLength(1);
  });

  it('leaves out a model priced by a kind of tier it does not know', () => {
    expect(reduceModelsDev(payload({ input: 1, output: 1, tiers: [{ input: 2, output: 2, tier: { type: 'time', size: 1 } }] })).prices).toEqual([]);
  });

  it.each([
    ['a list', []],
    ['a string', 'nope'],
    ['a provider without models', { openai: {} }],
    ['models that are a list', { openai: { models: [] } }],
    ['a price that is text', payload({ input: '1', output: 1 })],
    ['a negative price', payload({ input: -1, output: 1 })],
    ['an absurd price', payload({ input: 1, output: 1_000_000 })],
    ['a bad cache price', payload({ input: 1, output: 1, cache_read: null })],
    ['tiers that are not a list', payload({ input: 1, output: 1, tiers: {} })],
    ['a tier without size', payload({ input: 1, output: 1, tiers: [{ input: 1, output: 1, tier: { type: 'context' } }] })],
    ['a tier with a bad price', payload({ input: 1, output: 1, tiers: [{ input: -1, output: 1, tier: { type: 'context', size: 5 } }] })],
    ['a cost that is a number', payload(3)],
  ])('refuses the whole file for %s', (_name, data) => {
    expect(() => reduceModelsDev(data)).toThrow();
  });

  it('refuses names too long to store', () => {
    expect(() => reduceModelsDev({ openai: { models: { ['x'.repeat(201)]: model({ input: 1, output: 1 }) } } })).toThrow();
  });
});

describe('models listed without a usable price', () => {
  it.each([
    ['no cost', undefined],
    ['half a price', { input: 1 }],
    ['both at zero', { input: 0, output: 0 }],
    ['an unknown kind of tier', { input: 1, output: 1, tiers: [{ input: 2, output: 2, tier: { type: 'time', size: 1 } }] }],
  ])('are told apart from the ones not listed: %s', (_name, cost) => {
    expect(reduceModelsDev(payload(cost)).unpriced).toEqual([{ provider: 'openai', model: 'm' }]);
  });
});
