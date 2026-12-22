import { beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../../config/index.js';
import { db } from '../../../database/index.js';
import { retiredPrices } from '../../../modules/ai-prices/bundled.js';
import type { PriceRow } from '../../../modules/ai-prices/catalog.js';
import { MAX_LIST_BYTES, downloadPrices } from '../../../modules/ai-prices/download.js';
import { recordShippedPrices } from '../../../modules/ai-prices/history.js';
import { priceLookupFor, resetPriceCache, utcDay } from '../../../modules/ai-prices/service.js';
import { createTestContext } from '../../helpers/index.js';

/** A list long enough to be believed, plus the models of a test. */
const list = (extra: Record<string, { input: number; output?: number; tiers?: unknown[] }> = {}, filler = 600) => ({
  testco: {
    models: Object.fromEntries([
      ...Array.from({ length: filler }, (_, i) => [`filler-${i}`, { cost: { input: 1, output: 1 } }]),
      ...Object.entries(extra).map(([id, cost]) => [id, { cost }]),
    ]),
  },
});
const answering = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

/** A download against the given shipped prices (none: only what the list brought). */
const download = (fetcher: Parameters<typeof downloadPrices>[0], shipped: PriceRow[] = [], day = utcDay(new Date())) =>
  downloadPrices(fetcher, { shipped, today: day });
const plus = (days: number) => utcDay(new Date(Date.now() + days * 86_400_000));

const stored = (model: string) =>
  db.selectFrom('ai_prices').select(['valid_from', 'tiers']).where('model', '=', model).orderBy('valid_from').execute();
const count = async () => Number((await db.selectFrom('ai_prices').select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow()).n);

describe('AI price download', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await db.deleteFrom('ai_prices').execute();
    resetPriceCache();
  });

  it('makes no request when it is turned off', async () => {
    const fetcher = answering(list());
    const settings = config as { AI_PRICES_DOWNLOAD_ENABLED: boolean };
    settings.AI_PRICES_DOWNLOAD_ENABLED = false;
    try {
      expect(await download(fetcher)).toEqual({ status: 'disabled' });
    } finally {
      settings.AI_PRICES_DOWNLOAD_ENABLED = true;
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sends nothing but the request', async () => {
    const fetcher = answering(list());
    await download(fetcher);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://models.dev/api.json');
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ accept: 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('adds a row only when a price changes', async () => {
    expect(await download(answering(list({ m: { input: 1, output: 2 } })))).toMatchObject({ status: 'ok' });
    expect(await download(answering(list({ m: { input: 1, output: 2 } })))).toEqual({ status: 'ok', changed: 0 });
    expect(await stored('m')).toHaveLength(1);
    expect(await download(answering(list({ m: { input: 3, output: 4 } })))).toEqual({ status: 'ok', changed: 1 });
    // The same day: the row of today is replaced.
    const rows = await stored('m');
    expect(rows).toHaveLength(1);
    expect(rows[0].tiers[0]).toMatchObject({ input: 3, output: 4 });
  });

  const shipped = (input: number, validFrom = plus(-10)): PriceRow => ({
    provider: 'testco',
    model: 'm',
    validFrom,
    tiers: [{ minInput: 0, input, output: 2, cacheRead: null, cacheWrite: null }],
  });
  const inputs = async () => (await stored('m')).map((r) => r.tiers[0]?.input ?? null);
  const onDay = async (day: string) => {
    resetPriceCache();
    const { project } = await createTestContext();
    const prices = await priceLookupFor([project.id], { from: new Date(day), to: new Date(day) });
    return prices.priceFor({ projectId: project.id, provider: 'testco', model: 'm', day })?.tiers[0].input ?? null;
  };

  it('keeps the shipped price for the days before its first change', async () => {
    await download(answering(list({ m: { input: 2, output: 2 } })), [shipped(1)]);
    expect(await inputs()).toEqual([1, 2]);
    expect(await onDay('2000-01-01')).toBe(1);
    expect(await onDay(plus(0))).toBe(2);
  });

  it('keeps it too when the list changes a price on the day it was shipped', async () => {
    await download(answering(list({ m: { input: 2, output: 2 } })), [shipped(1, plus(0))]);
    expect(await inputs()).toEqual([1, 2]);
    expect(await onDay(plus(-1))).toBe(1);
  });

  it('records the shipped prices of each version once, so past days keep them', async () => {
    await recordShippedPrices([shipped(1, plus(-30))]);
    await Promise.all([recordShippedPrices([shipped(3, plus(-10))]), recordShippedPrices([shipped(3, plus(-10))])]);
    // The same price in a later version, and an older version started again, add nothing.
    await recordShippedPrices([shipped(3, plus(-5))]);
    await recordShippedPrices([shipped(1, plus(-30))]);
    expect(await inputs()).toEqual([1, 3]);
    expect(await onDay(plus(-20))).toBe(1);
    expect(await onDay(plus(0))).toBe(3);
    expect((await db.selectFrom('ai_prices').select('source').where('model', '=', 'm').execute()).map((r) => r.source)).toEqual(['bundled', 'bundled']);
  });

  it.each([
    ['turned 0/0', { input: 0, output: 0 }],
    ['half priced', { input: 1 }],
    ['given a tier it cannot read', { input: 1, output: 1, tiers: [{ input: 2, output: 2, tier: { type: 'time', size: 1 } }] }],
  ])('has no price for a model %s, from that day', async (_name, cost) => {
    await download(answering(list({ m: { input: 1, output: 2 } })), [], plus(-3));
    expect(await download(answering(list({ m: cost as never })))).toEqual({ status: 'ok', changed: 1 });
    expect(await inputs()).toEqual([1, null]);
    expect(await onDay(plus(-1))).toBe(1);
    expect(await onDay(plus(0))).toBeNull();
    // It comes back when the list prices it again.
    await download(answering(list({ m: { input: 4, output: 2 } })), [], plus(1));
    expect(await onDay(plus(1))).toBe(4);
  });

  it('withdraws a model only when three downloads in a row lack it', async () => {
    const withIt = answering(list({ m: { input: 1, output: 2 } }));
    const without = () => answering(list());
    await download(withIt, [], plus(-10));
    await download(without(), [], plus(-9));
    await download(without(), [], plus(-9));
    await download(without(), [], plus(-8));
    expect(await inputs()).toEqual([1]);
    // Seen again: the count starts over.
    await download(answering(list({ m: { input: 1, output: 2 } })), [], plus(-7));
    await download(without(), [], plus(-6));
    await download(without(), [], plus(-5));
    expect(await inputs()).toEqual([1]);
    expect(await download(without(), [], plus(-4))).toEqual({ status: 'ok', changed: 1 });
    expect(await inputs()).toEqual([1, null]);
  });

  it('never withdraws a retired model the release keeps', async () => {
    const [kept] = retiredPrices();
    for (const days of [-3, -2, -1, 0]) await download(answering(list()), [kept], plus(days));
    const rows = await db.selectFrom('ai_prices').select('tiers').where('model', '=', kept.model).where('provider', '=', kept.provider).execute();
    expect(rows.map((r) => r.tiers.length)).toEqual([1]);
  });

  it('refuses a list that would take the price off most models', async () => {
    await download(answering(list({}, 1400)));
    expect(await download(answering(list({}, 600)))).toMatchObject({ status: 'failed' });
  });

  it.each([
    ['refused', answering('no', 500)],
    ['not json', answering('<html>')],
    ['the wrong shape', answering([1, 2])],
    ['an absurd number', answering(list({ m: { input: 1, output: 1e9 } }))],
    ['cut short', answering(list({}, 10))],
    ['too large', answering(' '.repeat(MAX_LIST_BYTES + 1))],
    ['unreachable', vi.fn(async () => { throw new Error('ENOTFOUND'); })],
  ])('keeps the previous prices when the list is %s', async (_name, fetcher) => {
    await download(answering(list({ m: { input: 1, output: 2 } })));
    const before = await count();
    expect(await download(fetcher as never)).toMatchObject({ status: 'failed' });
    expect(await count()).toBe(before);
    expect((await stored('m'))[0].tiers[0]).toMatchObject({ input: 1, output: 2 });
  });

  it('refuses a list whose prices moved by a factor of a thousand', async () => {
    await download(answering(list()));
    const rescaled = list();
    for (const m of Object.values(rescaled.testco.models) as Array<{ cost: { input: number } }>) m.cost.input = 1000;
    expect(await download(answering(rescaled))).toMatchObject({ status: 'failed' });
    expect((await stored('filler-0'))[0].tiers[0].input).toBe(1);
  });
});
