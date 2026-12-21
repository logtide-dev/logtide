import { beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../../../config/index.js';
import { db } from '../../../database/index.js';
import { bundledPrices } from '../../../modules/ai-prices/bundled.js';
import { MAX_LIST_BYTES, downloadPrices } from '../../../modules/ai-prices/download.js';
import { priceLookupFor, resetPriceCache, utcDay } from '../../../modules/ai-prices/service.js';
import { createTestContext } from '../../helpers/index.js';

/** A list long enough to be believed, plus the models of a test. */
const list = (extra: Record<string, { input: number; output: number }> = {}, filler = 600) => ({
  testco: {
    models: Object.fromEntries([
      ...Array.from({ length: filler }, (_, i) => [`filler-${i}`, { cost: { input: 1, output: 1 } }]),
      ...Object.entries(extra).map(([id, cost]) => [id, { cost }]),
    ]),
  },
});
const answering = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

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
      expect(await downloadPrices(fetcher)).toEqual({ status: 'disabled' });
    } finally {
      settings.AI_PRICES_DOWNLOAD_ENABLED = true;
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sends nothing but the request', async () => {
    const fetcher = answering(list());
    await downloadPrices(fetcher);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://models.dev/api.json');
    expect(init.body).toBeUndefined();
    expect(init.headers).toEqual({ accept: 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('adds a row only when a price changes', async () => {
    expect(await downloadPrices(answering(list({ m: { input: 1, output: 2 } })))).toMatchObject({ status: 'ok' });
    expect(await downloadPrices(answering(list({ m: { input: 1, output: 2 } })))).toEqual({ status: 'ok', changed: 0 });
    expect(await stored('m')).toHaveLength(1);
    expect(await downloadPrices(answering(list({ m: { input: 3, output: 4 } })))).toEqual({ status: 'ok', changed: 1 });
    // The same day: the row of today is replaced.
    const rows = await stored('m');
    expect(rows).toHaveLength(1);
    expect(rows[0].tiers[0]).toMatchObject({ input: 3, output: 4 });
  });

  it('keeps the shipped price for the days before its first change', async () => {
    const shipped = bundledPrices().find((r) => r.provider === 'openai' && r.tiers.length === 1 && r.tiers[0].input > 0)!;
    const changed = { input: shipped.tiers[0].input * 2, output: shipped.tiers[0].output };
    await downloadPrices(answering({ ...list(), openai: { models: { [shipped.model]: { cost: changed } } } }));
    const rows = await stored(shipped.model);
    expect(rows.map((r) => r.tiers[0].input)).toEqual([shipped.tiers[0].input, changed.input]);
    const { project } = await createTestContext();
    const prices = await priceLookupFor([project.id]);
    const on = (date: string) => prices.priceFor({ projectId: project.id, provider: 'openai', model: shipped.model, day: date })!.tiers[0].input;
    expect(on('2000-01-01')).toBe(shipped.tiers[0].input);
    expect(on(utcDay(new Date()))).toBe(changed.input);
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
    await downloadPrices(answering(list({ m: { input: 1, output: 2 } })));
    const before = await count();
    expect(await downloadPrices(fetcher as never)).toMatchObject({ status: 'failed' });
    expect(await count()).toBe(before);
    expect((await stored('m'))[0].tiers[0]).toMatchObject({ input: 1, output: 2 });
  });

  it('refuses a list whose prices moved by a factor of a thousand', async () => {
    await downloadPrices(answering(list()));
    const rescaled = list();
    for (const m of Object.values(rescaled.testco.models) as Array<{ cost: { input: number } }>) m.cost.input = 1000;
    expect(await downloadPrices(answering(rescaled))).toMatchObject({ status: 'failed' });
    expect((await stored('filler-0'))[0].tiers[0].input).toBe(1);
  });
});
