import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GrokPool } from '../../../modules/log-pipeline/grok-pool.js';
import { poolSize } from '../../../modules/log-pipeline/limits.js';

const EVIL = '(a|aa)+$';
const EVIL_VALUE = 'a'.repeat(60) + 'b';
const A = 'org-a';
const B = 'org-b';

const pools: GrokPool[] = [];
function pool(opts?: ConstructorParameters<typeof GrokPool>[0]): GrokPool {
  const p = new GrokPool(opts);
  pools.push(p);
  return p;
}
/** Starts every thread, so that the timings below do not include it. */
async function warm(p: GrokPool, threads: number): Promise<void> {
  await Promise.all(
    Array.from({ length: threads }, () => p.run({ organizationId: 'warm', source: 'x', values: ['x'], budgetMs: 1000 }))
  );
  const { slots } = p as unknown as { slots: Array<{ ready: boolean }> };
  await vi.waitFor(() => expect(slots.filter((s) => s.ready)).toHaveLength(threads), { timeout: 5000, interval: 10 });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((p) => p.close()));
});

describe('GrokPool results', () => {
  it('returns groups in the order of the values, null when a value does not match', async () => {
    const values = Array.from({ length: 1000 }, (_, i) => (i % 3 === 0 ? 'nothing' : `id=${i}`));
    const res = await pool({ size: 2 }).run({ organizationId: A, source: 'id=(?<id>\\d+)', values, budgetMs: 1000 });
    expect(res.outcome).toBe('ok');
    expect(res.groups).toEqual(values.map((_, i) => (i % 3 === 0 ? null : { id: String(i) })));
    expect(res.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('returns an empty object for a match without named groups and undefined for an unused group', async () => {
    const p = pool({ size: 1 });
    expect((await p.run({ organizationId: A, source: 'x', values: ['x'], budgetMs: 1000 })).groups).toEqual([{}]);
    const res = await p.run({ organizationId: A, source: '(?<a>a)|(?<b>b)', values: ['b'], budgetMs: 1000 });
    expect(res.groups[0]?.b).toBe('b');
    expect(res.groups[0]?.a).toBeUndefined();
  });

  it('reports an invalid pattern, also with no values', async () => {
    const p = pool({ size: 1 });
    const res = await p.run({ organizationId: A, source: '(', values: ['x', 'y'], budgetMs: 1000 });
    expect(res.outcome).toBe('invalid');
    expect(res.groups).toEqual([undefined, undefined]);
    expect((await p.run({ organizationId: A, source: '(', values: [], budgetMs: 1000 })).outcome).toBe('invalid');
    expect((await p.run({ organizationId: A, source: 'x', values: [], budgetMs: 1000 })).outcome).toBe('ok');
  });
});

describe('GrokPool time limits', () => {
  it('keeps every result that was ready and suspends the pattern of a slow value', async () => {
    const p = pool({ size: 1 });
    const values = ['aaa', 'a', 'aa', EVIL_VALUE, 'aaaa'];
    const res = await p.run({ organizationId: A, source: EVIL, values, budgetMs: 1000 });
    expect(res.outcome).toBe('timeout');
    expect(res.groups).toEqual([{}, {}, {}, undefined, undefined]);
    expect(res.elapsedMs).toBeLessThan(1000);

    const again = await p.run({ organizationId: A, source: EVIL, values: ['a'], budgetMs: 1000 });
    expect(again).toMatchObject({ outcome: 'suspended', groups: [undefined], elapsedMs: 0 });

    // Other patterns, and the same one in another organization, still run.
    expect((await p.run({ organizationId: A, source: 'a', values: ['a'], budgetMs: 1000 })).outcome).toBe('ok');
    expect((await p.run({ organizationId: B, source: EVIL, values: ['a'], budgetMs: 1000 })).outcome).toBe('ok');
  });

  it('keeps the suspensions of a scope apart', async () => {
    const p = pool({ size: 1 });
    const evil = (scope?: string) => p.run({ organizationId: A, source: EVIL, values: [EVIL_VALUE], budgetMs: 1000, scope });
    expect((await evil('preview')).outcome).toBe('timeout');
    expect((await evil('preview')).outcome).toBe('suspended');
    expect((await evil()).outcome).toBe('timeout');
  });

  it('does not run a batch that was queued when its pattern got suspended', async () => {
    const p = pool({ size: 1 });
    const [first, second] = await Promise.all([
      p.run({ organizationId: A, source: EVIL, values: [EVIL_VALUE], budgetMs: 1000 }),
      p.run({ organizationId: A, source: EVIL, values: [EVIL_VALUE], budgetMs: 1000 }),
    ]);
    expect(first.outcome).toBe('timeout');
    expect(second).toMatchObject({ outcome: 'suspended', elapsedMs: 0 });
  });

  it('tries the pattern again after suspendMs', async () => {
    const p = pool({ size: 1, suspendMs: 60_000 });
    await p.run({ organizationId: A, source: EVIL, values: [EVIL_VALUE], budgetMs: 1000 });
    expect((await p.run({ organizationId: A, source: EVIL, values: ['a'], budgetMs: 1000 })).outcome).toBe('suspended');
    const later = Date.now() + 60_001;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect((await p.run({ organizationId: A, source: EVIL, values: ['a'], budgetMs: 1000 })).outcome).toBe('ok');
  });

  it('stops at the batch budget without suspending the pattern', async () => {
    // The per value limit is out of reach: only the batch runs out of time.
    const p = pool({ size: 1, valueBudgetMs: 60_000 });
    const res = await p.run({ organizationId: A, source: EVIL, values: ['a', EVIL_VALUE], budgetMs: 150 });
    expect(res.outcome).toBe('timeout');
    expect(res.groups).toEqual([{}, undefined]);
    expect(res.elapsedMs).toBeGreaterThanOrEqual(150);
    expect((await p.run({ organizationId: A, source: EVIL, values: ['a'], budgetMs: 1000 })).outcome).toBe('ok');
  });

  it('gives up waiting for a thread after queueWaitMs, without suspending', async () => {
    const p = pool({ size: 1, valueBudgetMs: 60_000, queueWaitMs: 200 });
    await warm(p, 1);
    const busy = p.run({ organizationId: A, source: EVIL, values: [EVIL_VALUE], budgetMs: 1000 });
    const waiting = await p.run({ organizationId: A, source: 'x', values: ['x'], budgetMs: 1000 });
    expect(waiting).toMatchObject({ outcome: 'overload', groups: [undefined], elapsedMs: 0 });
    expect(waiting.waitedMs).toBeGreaterThanOrEqual(190);
    await busy;
    expect((await p.run({ organizationId: A, source: 'x', values: ['x'], budgetMs: 1000 })).outcome).toBe('ok');
  });

  it('honours a shorter wait asked by the caller', async () => {
    const p = pool({ size: 1, valueBudgetMs: 60_000 });
    await warm(p, 1);
    const busy = p.run({ organizationId: A, source: EVIL, values: [EVIL_VALUE], budgetMs: 1000 });
    const res = await p.run({ organizationId: A, source: 'x', values: ['x'], budgetMs: 1000, waitMs: 50 });
    expect(res.outcome).toBe('overload');
    expect(res.waitedMs).toBeLessThan(900);
    await busy;
  });
});

describe('GrokPool turns', () => {
  /** A batch that keeps its thread for about `ms`. */
  const hold = (p: GrokPool, organizationId: string, ms: number) =>
    p.run({ organizationId, source: EVIL, values: [EVIL_VALUE], budgetMs: ms });

  it('alternates between waiting organizations', async () => {
    const p = pool({ size: 1, valueBudgetMs: 60_000 });
    await warm(p, 1);
    const order: string[] = [];
    const quick = (organizationId: string) =>
      p.run({ organizationId, source: 'x', values: ['x'], budgetMs: 1000 }).then(() => order.push(organizationId));
    const jobs = [hold(p, A, 100), quick(A), quick(A), quick(A), quick(B), quick(B), quick(B)];
    await Promise.all(jobs);
    expect(order).toEqual([B, A, B, A, B, A]);
  });

  it('serves a backlog while other organizations keep coming back', async () => {
    const p = pool({ size: 2, valueBudgetMs: 60_000 });
    await warm(p, 2);
    let stop = false;
    const loops = ['s1', 's2', 's3', 's4'].map(async (org) => {
      while (!stop) await hold(p, org, 60);
    });
    await sleep(150);
    const backlog = await Promise.all(
      Array.from({ length: 5 }, () => p.run({ organizationId: 'big', source: 'x', values: ['x'], budgetMs: 1000 }))
    );
    stop = true;
    await Promise.all(loops);
    expect(backlog.map((r) => r.outcome)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
  }, 20_000);

  it('lets one organization use every thread', async () => {
    const p = pool({ size: 4, valueBudgetMs: 60_000 });
    await warm(p, 4);
    const res = await Promise.all(Array.from({ length: 4 }, () => hold(p, A, 300)));
    // Nobody waited for another batch to finish.
    for (const r of res) expect(r.waitedMs).toBeLessThan(250);
  });

  it('keeps an organization within half of the threads while others wait', async () => {
    const p = pool({ size: 4, valueBudgetMs: 60_000 });
    await warm(p, 4);
    const order: string[] = [];
    const jobs = [...Array(8).fill(A), ...Array(4).fill(B)].map((org: string) => hold(p, org, 150).then(() => order.push(org)));
    await Promise.all(jobs);
    // A was alone when it took the four threads; from then on it is two each.
    const rounds = [order.slice(0, 4), order.slice(4, 8), order.slice(8)].map((r) => r.sort().join(' '));
    const [a, b] = [A, B];
    expect(rounds).toEqual([`${a} ${a} ${a} ${a}`, `${a} ${a} ${b} ${b}`, `${a} ${a} ${b} ${b}`]);
  });
});

describe('GrokPool and the process around it', () => {
  it('does not hold the event loop during a pathological pattern', async () => {
    const p = pool({ size: 2 });
    await warm(p, 2);
    await sleep(50);
    let last = performance.now();
    let worst = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
    }, 10);
    const res = await p.run({ organizationId: A, source: EVIL, values: [EVIL_VALUE], budgetMs: 1000 });
    await sleep(100); // the replacement thread starts here
    clearInterval(timer);
    expect(res.outcome).toBe('timeout');
    expect(worst).toBeLessThan(50);
  });

  it('settles every caller on close', async () => {
    const p = pool({ size: 1, valueBudgetMs: 60_000 });
    await warm(p, 1);
    const jobs = [0, 1].map(() => p.run({ organizationId: A, source: EVIL, values: ['a', EVIL_VALUE], budgetMs: 60_000 }));
    await sleep(50);
    await p.close();
    const [first, second] = await Promise.all(jobs);
    expect(first).toMatchObject({ outcome: 'overload', groups: [{}, undefined] });
    expect(second.outcome).toBe('overload');
    expect((await p.run({ organizationId: A, source: 'x', values: ['x'], budgetMs: 1000 })).outcome).toBe('overload');
  });

  it('uses 2 to 4 threads', () => {
    expect(poolSize()).toBeGreaterThanOrEqual(2);
    expect(poolSize()).toBeLessThanOrEqual(4);
  });

  it('never keeps a process alive, even with a thread that is busy', async () => {
    const url = pathToFileURL(path.resolve(__dirname, '../../../modules/log-pipeline/grok-pool.ts')).href;
    const script = `
      const { GrokPool } = await import(${JSON.stringify(url)});
      const pool = new GrokPool({ size: 2, valueBudgetMs: 600000 });
      const keep = setTimeout(() => {}, 60000);
      const r = await pool.run({ organizationId: 'a', source: '(?<w>x)', values: ['x'], budgetMs: 1000 });
      void pool.run({ organizationId: 'a', source: ${JSON.stringify(EVIL)}, values: [${JSON.stringify(EVIL_VALUE)}], budgetMs: 600000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      clearTimeout(keep);
      console.log('done ' + r.groups[0].w);
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: path.resolve(__dirname, '../../../..'),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const kill = setTimeout(() => child.kill('SIGKILL'), 25_000);
    const code = await new Promise((resolve) => child.on('exit', resolve));
    clearTimeout(kill);
    expect(out.trim()).toBe('done x');
    expect(code).toBe(0);
  }, 30_000);
});

describe('GrokPool memory limits', () => {
  it('refuses a batch when too much text is waiting already, and accepts again later', async () => {
    const p = pool({ size: 1, maxWaitingChars: 100 });
    const run = (values: string[]) => p.run({ organizationId: A, source: 'a', values, budgetMs: 1000 });
    const first = run(['a'.repeat(80)]);
    expect((await run(['a'.repeat(30)])).outcome).toBe('overload');
    expect((await first).outcome).toBe('ok');
    expect((await run(['a'.repeat(80)])).outcome).toBe('ok');
  });
});
