import { describe, expect, it } from 'vitest';
import { buildCatalog, withOrganization } from '../../../modules/ai-prices/catalog.js';
import { matchModel } from '../../../modules/ai-prices/match.js';
import { costOf, priceLookup, sampledCost } from '../../../modules/ai-prices/cost.js';
import { price, tier, usage } from './fixtures.js';

const catalog = (sources: Partial<Parameters<typeof buildCatalog>[0]>) =>
  buildCatalog({ bundled: [], downloaded: [], organization: [], ...sources });

const priceOn = (c: ReturnType<typeof catalog>, provider: string | null, model: string, day = '2026-06-15') =>
  matchModel(provider, model, c)?.priceOn(day) ?? null;

const cost = (rows: Parameters<typeof costOf>[0], c: ReturnType<typeof catalog>) => costOf(rows, priceLookup(() => c, c.thresholdsBetween()));

describe('price sources', () => {
  const bundled = [price('openai', 'gpt-4o', tier(1, 2))];
  const downloaded = [price('openai', 'gpt-4o', tier(3, 4), '2026-01-01')];
  const organization = [price('openai', 'gpt-4o', tier(5, 6), '2026-01-01')];

  it('takes the organization price, then the downloaded one, then the bundled one', () => {
    const of = (s: Parameters<typeof catalog>[0]) => priceOn(catalog(s), 'openai', 'gpt-4o');
    expect(of({ bundled, downloaded, organization })).toMatchObject({ source: 'organization', tiers: [{ input: 5 }] });
    expect(of({ bundled, downloaded })).toMatchObject({ source: 'downloaded', tiers: [{ input: 3 }] });
    expect(of({ bundled })).toMatchObject({ source: 'bundled', tiers: [{ input: 1 }] });
  });

  it('applies the last price started by the day, and the first known one before it', () => {
    const c = catalog({
      downloaded: [price('openai', 'gpt-4o', tier(2, 2), '2026-03-01'), price('openai', 'gpt-4o', tier(1, 1), '2026-02-01')],
    });
    const on = (day: string) => priceOn(c, 'openai', 'gpt-4o', day)!.tiers[0].input;
    expect([on('2025-12-31'), on('2026-02-01'), on('2026-02-28'), on('2026-03-01'), on('2027-01-01')]).toEqual([1, 1, 1, 2, 2]);
  });

  it('keeps the public price for the days before an organization price starts', () => {
    const c = catalog({ bundled, organization: [price('openai', 'gpt-4o', tier(9, 9), '2026-06-01')] });
    expect(priceOn(c, 'openai', 'gpt-4o', '2026-05-31')).toMatchObject({ source: 'bundled' });
    expect(priceOn(c, 'openai', 'gpt-4o', '2026-06-01')).toMatchObject({ source: 'organization' });
  });

  it('uses the first organization price before its date when there is no other', () => {
    const c = catalog({ organization: [price('', 'mine', tier(9, 9), '2026-06-01')] });
    expect(priceOn(c, null, 'mine', '2026-01-01')).toMatchObject({ source: 'organization' });
  });
});

describe('model matching', () => {
  const c = catalog({
    bundled: [
      price('openai', 'gpt-4o', tier(1, 2)),
      price('openai', 'gpt-4o-2024-05-13', tier(5, 15)),
      price('azure', 'gpt-4o', tier(1, 2)),
      price('anthropic', 'claude-x', tier(3, 15)),
      price('google-vertex-anthropic', 'claude-y', tier(3, 15)),
      price('amazon-bedrock', 'eu.anthropic.claude-z', tier(4, 4)),
      price('amazon-bedrock', 'anthropic.claude-z', tier(3, 3)),
      price('openai', 'split', tier(1, 1)),
      price('reseller', 'split', tier(2, 2)),
      price('google', 'gem', tier(1, 1)),
      price('google-vertex', 'gem', tier(7, 7)),
    ],
  });
  const input = (provider: string | null, model: string) => priceOn(c, provider, model)?.tiers[0].input ?? null;

  it('matches provider and exact name before anything else', () => {
    expect(input('openai', 'gpt-4o-2024-05-13')).toBe(5);
  });

  it('drops a final date, a region prefix and a provider prefix', () => {
    expect(input('openai', 'gpt-4o-2024-08-06')).toBe(1);
    expect(input('openai', 'gpt-4o-20240806')).toBe(1);
    expect(input('anthropic', 'claude-x@20250101')).toBe(3);
    expect(input('aws.bedrock', 'eu.anthropic.claude-z')).toBe(4);
    expect(input('aws.bedrock', 'us.anthropic.claude-z')).toBe(3);
    expect(input('openai', 'openai/gpt-4o')).toBe(1);
    expect(input('anthropic', 'us.anthropic.claude-x')).toBe(3);
  });

  it('does not read a version number as a date', () => {
    expect(input('openai', 'gpt-4o-9999')).toBeNull();
    expect(input('openai', 'gpt-4o-2024-99-99')).toBeNull();
  });

  it('knows the OpenTelemetry provider names', () => {
    expect(input('gcp.vertex_ai', 'claude-y')).toBe(3);
    expect(input('gcp.gemini', 'gem')).toBe(1);
    expect(input('azure.ai.openai', 'gpt-4o')).toBe(1);
    // Either of two catalogs, at two prices.
    expect(input('gcp.gen_ai', 'gem')).toBeNull();
  });

  it('matches by name alone only when every provider that has it asks the same', () => {
    expect(input(null, 'gpt-4o')).toBe(1);
    expect(input('my-proxy', 'gpt-4o')).toBe(1);
    expect(input(null, 'claude-x')).toBe(3);
    expect(input(null, 'split')).toBeNull();
    expect(input('my-proxy', 'split')).toBeNull();
    expect(input('openai', 'split')).toBe(1);
    expect(input(null, 'nothing')).toBeNull();
  });
});

describe('cost', () => {
  const c = catalog({
    bundled: [
      price('openai', 'gpt-4o', [tier(2, 10, { cacheRead: 0.5, cacheWrite: 3 }), tier(4, 20, { minInput: 200_000 })]),
      price('openai', 'nocache', tier(2, 10)),
      price('openai', 'free', tier(0, 0)),
    ],
  });

  it('prices input, output, cache read and write per million tokens', () => {
    const r = cost([usage({ inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 1_000_000 })], c);
    expect(r).toEqual({ usd: 2 + 5 + 1 + 3, partial: false, missingModels: [], unpricedTokens: false, missingUsage: false, sampled: false, cacheOutsideInput: false });
  });

  it('charges cached tokens as input when the model has no cache price', () => {
    expect(cost([usage({ model: 'nocache', inputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 })], c).usd).toBe(4);
  });

  it('applies the tier the call is over', () => {
    expect(c.thresholdsBetween()).toEqual([200_000]);
    expect(cost([usage({ contextBand: 0 })], c).usd).toBe(2);
    // The higher tier has no cache price of its own.
    expect(cost([usage({ contextBand: 1, inputTokens: 0, cacheReadTokens: 1_000_000 })], c).usd).toBe(4);
    expect(cost([usage({ contextBand: 1 })], c).usd).toBe(4);
  });

  it('is null and never zero when no call has a price', () => {
    const r = cost([usage({ model: 'unknown-one' }), usage({ model: null, provider: null })], c);
    expect(r).toEqual({ usd: null, partial: true, missingModels: ['unknown-one', 'unknown model'], unpricedTokens: false, missingUsage: false, sampled: false, cacheOutsideInput: false });
    expect(cost([], c)).toEqual({ usd: null, partial: false, missingModels: [], unpricedTokens: false, missingUsage: false, sampled: false, cacheOutsideInput: false });
  });

  it('is partial with a model it cannot price', () => {
    const r = cost([usage({}), usage({ model: 'mystery' }), usage({ model: 'mystery', day: '2026-06-16' })], c);
    expect(r).toMatchObject({ usd: 2, partial: true, missingModels: ['mystery'] });
  });

  it('is partial with reasoning or audio tokens and with calls that have no token counts', () => {
    expect(cost([usage({ hasUnpricedTokens: true })], c)).toMatchObject({ usd: 2, partial: true, unpricedTokens: true });
    expect(cost([usage({ calls: 2, callsWithoutUsage: 1 })], c)).toMatchObject({ usd: 2, partial: true, missingUsage: true });
  });

  it('is null, not zero, when no priced call has token counts', () => {
    const r = cost([usage({ inputTokens: 0, calls: 2, callsWithoutUsage: 2 })], c);
    expect(r).toMatchObject({ usd: null, partial: true, missingUsage: true });
  });

  it('is zero only for a price that is zero', () => {
    expect(cost([usage({ model: 'free' })], c)).toMatchObject({ usd: 0, partial: false });
  });

  it('prices each project with its own catalog', () => {
    const other = catalog({ organization: [price('openai', 'gpt-4o', tier(100, 100))] });
    const lookup = priceLookup((projectId) => (projectId === 'p2' ? other : c), c.thresholdsBetween());
    expect(costOf([usage({}), usage({ projectId: 'p2' })], lookup).usd).toBe(102);
  });
});

describe('organization prices', () => {
  it('match the provider whatever its case', () => {
    const mine = [price('OpenAI', 'gpt-4o', tier(9, 9), '2026-01-01')];
    const c = catalog({ organization: mine, bundled: [price('openai', 'gpt-4o', tier(1, 2))] });
    expect(priceOn(c, 'openai', 'gpt-4o')).toMatchObject({ source: 'organization', tiers: [{ input: 9 }] });
    expect(priceOn(c, 'OpenAI', 'gpt-4o')).toMatchObject({ source: 'organization' });
    expect(priceOn(c, 'azure', 'gpt-4o')).not.toMatchObject({ source: 'organization' });
  });

  const bundled = [
    price('google', 'gemini-x', tier(3, 3)),
    price('amazon-bedrock', 'anthropic.claude-z', tier(3, 3)),
    price('azure', 'gpt-4o', tier(2, 2)),
    price('mistral', 'large', tier(2, 2)),
    price('openai', 'gpt-4o', tier(2, 2)),
    price('openai', 'gpt-4o-2024-08-06', tier(2, 2)),
  ];
  const own = (provider: string, model: string, input = 100, validFrom = '2026-01-01') => price(provider, model, tier(input, input), validFrom);
  const applied = (organization: ReturnType<typeof own>[], provider: string | null, model: string, day?: string) =>
    priceOn(withOrganization(catalog({ bundled }), organization), provider, model, day)?.tiers[0].input ?? null;

  it.each([
    ['gcp.gemini', 'gemini-x'],
    ['aws.bedrock', 'anthropic.claude-z'],
    ['azure.ai.openai', 'gpt-4o'],
    ['mistral_ai', 'large'],
    ['OpenAI', 'gpt-4o'],
  ])('applies the price saved under the name the spans report: %s', (provider, model) => {
    const organization = [own(provider, model, 100, '2026-06-01')];
    expect(applied(organization, provider, model)).toBe(100);
    // The days before it keep the public price.
    expect(applied(organization, provider, model, '2026-05-31')).not.toBeNull();
    expect(applied(organization, provider, model, '2026-05-31')).not.toBe(100);
  });

  it('applies a price saved under the catalog name of the provider', () => {
    expect(applied([own('amazon-bedrock', 'anthropic.claude-z')], 'aws.bedrock', 'anthropic.claude-z')).toBe(100);
  });

  it('wins over a public price of a longer name, and an exact name of its own wins over a shorter one', () => {
    expect(applied([own('openai', 'gpt-4o')], 'openai', 'gpt-4o-2024-08-06')).toBe(100);
    expect(applied([own('openai', 'gpt-4o'), own('openai', 'gpt-4o-2024-08-06', 7)], 'openai', 'gpt-4o-2024-08-06')).toBe(7);
    expect(applied([own('openai', 'gpt-4o-2024-08-06', 7)], 'openai', 'gpt-4o')).toBe(2);
  });

  it('applies a price with no provider to any provider, after one for the provider of the call', () => {
    expect(applied([own('', 'gpt-4o')], 'openai', 'gpt-4o')).toBe(100);
    expect(applied([own('', 'gpt-4o'), own('openai', 'gpt-4o', 7)], 'openai', 'gpt-4o')).toBe(7);
    expect(applied([own('', 'gpt-4o-2024-08-06'), own('openai', 'gpt-4o', 7)], 'openai', 'gpt-4o-2024-08-06')).toBe(7);
  });

  it('never applies the price of another provider', () => {
    expect(applied([own('azure', 'gpt-4o')], 'openai', 'gpt-4o')).toBe(2);
  });

  it('is not part of the agreement between public prices', () => {
    expect(applied([own('mine', 'gpt-4o')], null, 'gpt-4o')).toBe(2);
  });
});

describe('local runtimes', () => {
  const c = catalog({ bundled: [price('groq', 'gpt-oss:20b', tier(1, 1)), price('lmstudio', 'listed', tier(1, 1))] });

  it.each(['ollama', 'Ollama', 'vllm', 'lmstudio', 'lm_studio', 'llama.cpp', 'llamacpp', 'localai'])(
    'never takes a cloud price by name alone: %s',
    (provider) => {
      expect(priceOn(c, provider, 'gpt-oss:20b')).toBeNull();
    },
  );

  it('sees the runtime in the model prefix too', () => {
    expect(priceOn(c, null, 'ollama/gpt-oss:20b')).toBeNull();
    expect(priceOn(c, 'litellm', 'ollama_chat/gpt-oss:20b')).toBeNull();
  });

  it('keeps a price set by the organization and one listed for the runtime itself', () => {
    expect(priceOn(withOrganization(c, [price('ollama', 'gpt-oss:20b', tier(5, 5))]), 'ollama', 'gpt-oss:20b')?.tiers[0].input).toBe(5);
    expect(priceOn(c, 'lmstudio', 'listed')?.tiers[0].input).toBe(1);
  });
});

describe('history of the public price', () => {
  const stored = [price('openai', 'm', tier(5, 5), '2026-12-01'), price('openai', 'm', tier(6, 6), '2026-12-10')];

  it('applies a shipped price newer than the stored ones from its date', () => {
    const c = catalog({ bundled: [price('openai', 'm', tier(9, 9), '2027-03-01')], downloaded: stored });
    expect(priceOn(c, 'openai', 'm', '2027-02-28')).toMatchObject({ source: 'downloaded', tiers: [{ input: 6 }] });
    expect(priceOn(c, 'openai', 'm', '2027-03-01')).toMatchObject({ source: 'bundled', tiers: [{ input: 9 }] });
  });

  it('ignores a shipped price older than the last stored one', () => {
    const c = catalog({ bundled: [price('openai', 'm', tier(9, 9), '2026-12-05')], downloaded: stored });
    expect(priceOn(c, 'openai', 'm', '2027-01-01')?.tiers[0].input).toBe(6);
  });

  it('has no price from the day a model is withdrawn, the days before keeping theirs', () => {
    const gone = [...stored, { ...price('openai', 'm', [], '2026-12-20') }];
    const c = catalog({ downloaded: gone });
    expect(priceOn(c, 'openai', 'm', '2026-12-19')?.tiers[0].input).toBe(6);
    expect(priceOn(c, 'openai', 'm', '2026-12-20')).toBeNull();
    // A price of the organization starting later says nothing about the withdrawn days.
    const own = withOrganization(c, [price('openai', 'm', tier(1, 1), '2027-01-01')]);
    expect(priceOn(own, 'openai', 'm', '2026-12-25')).toBeNull();
    expect(priceOn(own, 'openai', 'm', '2027-01-01')?.tiers[0].input).toBe(1);
  });

  it('counts only the thresholds of the prices valid in the days read', () => {
    const at = (size: number, from: string) => price('openai', 'm', [tier(1, 1), tier(2, 2, { minInput: size })], from);
    const c = withOrganization(
      catalog({ downloaded: [at(10, '2026-01-01'), at(20, '2026-02-01'), at(30, '2026-03-01'), at(40, '2026-04-01')] }),
      [at(50, '2025-01-01'), at(60, '2026-05-01')],
    );
    expect(c.thresholdsBetween('2026-02-10', '2026-03-10')).toEqual([20, 30, 50]);
    expect(c.thresholdsBetween()).toEqual([10, 20, 30, 40, 50, 60]);
    // A day before the first price is priced with the first one.
    expect(catalog({ downloaded: [at(10, '2026-01-01'), at(20, '2026-02-01')] }).thresholdsBetween('2020-01-01', '2020-01-02')).toEqual([10]);
  });
});

describe('a cost that lacks calls', () => {
  const c = catalog({ bundled: [price('openai', 'gpt-4o', tier(2, 2))] });

  it('is partial when the conversation was sampled', () => {
    expect(sampledCost(cost([usage({})], c), true)).toMatchObject({ usd: 2, partial: true, sampled: true });
    expect(sampledCost(cost([usage({})], c), false)).toMatchObject({ usd: 2, partial: false, sampled: false });
    expect(sampledCost(null, true)).toBeNull();
  });

  it('is partial when the input did not include the cached tokens', () => {
    expect(cost([usage({ cacheOutsideInput: true })], c)).toMatchObject({ usd: 2, partial: true, cacheOutsideInput: true });
  });
});
