import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { GrokPool } from '../../modules/log-pipeline/grok-pool.js';
import { findInText, mainThreadLength, readerRegexPool, RegexBusyError, RegexRun, type UserRegex } from '../../utils/regex/match-run.js';

const SLOW = '(a|aa)+$';
const SLOW_TEXT = 'a'.repeat(60) + 'b';

const pools: GrokPool[] = [];
function pool(opts: ConstructorParameters<typeof GrokPool>[0] = {}): GrokPool {
  const p = new GrokPool({ size: 2, suspendMs: 0, ...opts });
  pools.push(p);
  return p;
}
const regex = (source: string, over: Partial<UserRegex> = {}): UserRegex => ({
  name: 'rule',
  source,
  flags: 'gi',
  find: 'places',
  mainUpTo: mainThreadLength(source, 'gi'),
  ...over,
});
/** What a run answers for one text. */
const ask = (run: RegexRun, r: UserRegex, text: string) =>
  run.one(() => (run.onMain(r, text) ? 'main' : run.matches(r, text)));
/** Longest time the event loop was held while `work` ran. */
async function longestHold(work: () => Promise<unknown>): Promise<number> {
  let longest = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  await work();
  longest = Math.max(longest, performance.now() - last);
  clearInterval(timer);
  return longest;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((p) => p.close()));
});
afterAll(() => readerRegexPool.close());

describe('RegexRun', () => {
  it('keeps plain expressions on the event loop, up to a length', async () => {
    const run = new RegexRun('org', { pool: pool() });
    expect(await ask(run, regex('\\bEMP-\\d{6}\\b'), 'x EMP-123456')).toBe('main');
    expect(mainThreadLength('\\bEMP-\\d{6}\\b', 'gi')).toBeGreaterThan(5_000);
    expect(mainThreadLength('[a-z]+@', 'gi')).toBeLessThan(1_000);
    expect(mainThreadLength('[a-z]+@', 'gi')).toBeGreaterThan(400);
    for (const source of [SLOW, '(?=a)b', '(a)\\1', '\\w+\\w+']) expect(mainThreadLength(source, 'gi'), source).toBe(-1);
  });

  it('finds on a thread what the engine finds here', async () => {
    const sources = [
      '(\\w+)@(\\w+)\\.com', '(?<=id=)\\d+', '\\d+(?=ms)', '(["\'])(.*?)\\1', '\\d*', '\\b', '(?:)', '^\\w+|\\w+$', '(a|b)?c?',
      '[^\\s,]+', '(\\d{1,3}\\.){3}\\d{1,3}', '(?!x)[a-z]+\\d', '.', '\\s+', 'é+', '\u{1F600}', '(x)|(\\d)',
    ];
    const texts = [
      '', 'a', 'abc id=42 took 17ms', 'mail bob@example.com, ann@test.com', `it's "quoted" and 'single'`, '10.0.0.1 -> 192.168.1.20',
      'È é ÉÉ \u{1F600}\u{1F600} x1', 'line one\nline two\n', 'aabbcc '.repeat(300),
    ];
    const run = new RegexRun('org', { pool: pool() });
    for (const source of sources) {
      const engine = new RegExp(source, 'gi');
      for (const text of texts) {
        const all = [...text.matchAll(engine)];
        const label = `${source} on ${text.slice(0, 40)}`;
        expect(await ask(run, regex(source, { mainUpTo: -1 }), text), label).toEqual(all.flatMap((m) => [m.index, m[0].length]));
        expect(await ask(run, regex(source, { mainUpTo: -1, find: 'texts' }), text), label).toEqual(all.map((m) => m[1] || m[0]));
      }
    }
  });

  it('answers slow only for the values it did not finish on', async () => {
    const told: Array<Map<string, number>> = [];
    const run = new RegexRun('org', { pool: pool(), onSlow: (slow) => told.push(slow) });
    const r = regex(SLOW);
    const texts = [...Array.from({ length: 50 }, (_, i) => 'a'.repeat(i + 1)), SLOW_TEXT, 'aa', `${SLOW_TEXT}!`, 'xa'];
    const started = performance.now();
    const hold = await longestHold(async () => {
      for (const text of texts) run.want(r, text);
      await run.resolve();
    });
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(hold).toBeLessThan(200);
    expect(texts.filter((text) => run.matches(r, text) === 'slow')).toEqual([SLOW_TEXT, `${SLOW_TEXT}!`]);
    expect(run.matches(r, 'xa')).toEqual([1, 1]);
    expect(told).toEqual([new Map([['rule', 2]])]);
  });

  it('spends a limited time on one batch, however many values are slow', async () => {
    const run = new RegexRun('org', { pool: pool() });
    const r = regex(SLOW);
    const texts = Array.from({ length: 500 }, (_, i) => `${SLOW_TEXT}${i}`);
    const started = performance.now();
    for (const text of texts) run.want(r, text);
    await run.resolve();
    expect(performance.now() - started).toBeLessThan(8_000);
    expect(texts.every((text) => run.matches(r, text) === 'slow')).toBe(true);
  }, 20_000);

  it('does unfinished work again from where it started', async () => {
    const run = new RegexRun('org', { pool: pool() });
    const [one, two] = [regex('a(?=b)'), regex('(?<=x)b')];
    const items = [{ text: 'ab' }, { text: 'plain' }, { text: 'xb ab' }];
    let calls = 0;
    const failed = await run.each(items, (item) => {
      calls++;
      const old = item.text;
      run.onUndo(() => (item.text = old));
      for (const r of [one, two]) {
        const found = run.matches(r, item.text);
        if (found === 'missing') {
          item.text += ' unfinished';
          return;
        }
        for (let i = 0; i < found.length; i += 2) item.text = `${item.text.slice(0, found[i] as number)}#${item.text.slice((found[i] as number) + 1)}`;
      }
      if (item.text === 'plain') throw new Error('no');
    });
    expect(items.map((item) => item.text)).toEqual(['#b', 'plain', 'x# #b']);
    expect(failed).toEqual([{ text: 'plain' }]);
    expect(calls).toBeLessThanOrEqual(9);
  });

  it('says when there was no thread, and does not wait for one again', async () => {
    const run = new RegexRun('org', { pool: pool({ size: 1, queueWaitMs: 0 }) });
    await expect(ask(run, regex(SLOW), 'aa')).rejects.toBeInstanceOf(RegexBusyError);
    const waiting = vi.spyOn(pools[0], 'run');
    await expect(ask(run, regex('(?=a)'), 'aa')).rejects.toBeInstanceOf(RegexBusyError);
    expect(waiting).not.toHaveBeenCalled();
  });
});

describe('organizations next to each other', () => {
  it('one with slow rules never keeps another without a thread', async () => {
    const shared = pool({ size: 2, queueWaitMs: 2_000 });
    let flooding = true;
    const flood = Array.from({ length: 30 }, async (_, i) => {
      while (flooding) {
        const run = new RegexRun('busy-org', { pool: shared });
        for (let n = 0; n < 20; n++) run.want(regex(SLOW), `${SLOW_TEXT}${i}-${n}`);
        // Its own batches wait for each other, and may give up.
        await run.resolve().catch((err) => expect(err).toBeInstanceOf(RegexBusyError));
      }
    });
    const waits: number[] = [];
    for (let n = 0; n < 40; n++) {
      const run = new RegexRun('other-org', { pool: shared });
      const started = performance.now();
      expect(await ask(run, regex('(?<=id=)\\d+'), `id=${n}`)).toEqual([3, String(n).length]);
      waits.push(performance.now() - started);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    flooding = false;
    await shared.close();
    await Promise.all(flood);
    waits.sort((a, b) => a - b);
    expect(waits[20]).toBeLessThan(200);
    expect(waits[39]).toBeLessThan(1_500);
  }, 30_000);
});

describe('findInText', () => {
  it('gives the first group or the match, up to a number', async () => {
    const text = 'ORD-1 ORD-22 ORD-333';
    expect(await findInText('org', { source: 'ORD-(\\d+)', flags: 'gi' }, text, 100)).toEqual({ outcome: 'ok', texts: ['1', '22', '333'] });
    expect(await findInText('org', { source: 'ord', flags: '' }, text, 1)).toEqual({ outcome: 'ok', texts: [] });
    expect(await findInText('org', { source: 'ORD', flags: '' }, text, 1)).toEqual({ outcome: 'ok', texts: ['ORD'] });
  });

  it('says what went wrong within its limit', async () => {
    const started = performance.now();
    expect(await findInText('org', { source: SLOW, flags: '' }, SLOW_TEXT, 1, 300)).toEqual({ outcome: 'slow' });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(await findInText('org', { source: '(', flags: '' }, 'x', 1)).toEqual({ outcome: 'invalid' });
  });
});
