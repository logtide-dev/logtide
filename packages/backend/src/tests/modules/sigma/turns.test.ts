import { describe, it, expect } from 'vitest';
import { NoTurn, Turns, type TurnLimits } from '../../../modules/sigma/turns.js';

const MINUTE = 60_000;
const limits = (over: Partial<TurnLimits> = {}): TurnLimits => ({ places: 2, waitMs: 1000, waitingEach: 5, allowanceMs: 30_000, ...over });

/** Work that ends when told, and says when it started. */
function held() {
  let end = () => {};
  const state = { started: false, end: () => end() };
  const work = () => new Promise<void>((resolve) => {
    state.started = true;
    end = resolve;
  });
  return { state, work };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 1));

describe('turns', () => {
  it('lets every organization pass, however eager two of them are', async () => {
    const turns = new Turns(limits());
    const order: string[] = [];
    const once = (name: string) => turns.run(name, async () => { order.push(name); await new Promise((r) => setTimeout(r, 5)); });
    const eager = (name: string) => Promise.all(Array.from({ length: 5 }, () => once(name)));
    await Promise.all([eager('a'), eager('b'), once('c')]);
    expect(order.indexOf('c')).toBeLessThanOrEqual(3);
    expect(order).toHaveLength(11);
  });

  it('runs one at a time for an organization, and so many in all', async () => {
    const turns = new Turns(limits());
    const [a1, a2, b, c] = [held(), held(), held(), held()];
    const all = [turns.run('a', a1.work), turns.run('a', a2.work), turns.run('b', b.work), turns.run('c', c.work)];
    await settle();
    expect([a1, a2, b, c].map((x) => x.state.started)).toEqual([true, false, true, false]);
    a1.state.end();
    await settle();
    // Its second one was first in line, but c has had nothing yet.
    expect([a2, c].map((x) => x.state.started)).toEqual([false, true]);
    b.state.end();
    await settle();
    expect(a2.state.started).toBe(true);
    a2.state.end();
    c.state.end();
    await Promise.all(all);
  });

  it('says no to a second one that asked to be alone, to too many waiting, and after waiting in vain', async () => {
    const turns = new Turns(limits({ places: 1, waitMs: 20, waitingEach: 1 }));
    const first = held();
    const running = turns.run('a', first.work, { alone: 'preview' });
    await expect(turns.run('a', async () => {}, { alone: 'preview' })).rejects.toMatchObject({ reason: 'own' });
    const waiting = expect(turns.run('a', async () => {})).rejects.toMatchObject({ reason: 'busy' });
    await expect(turns.run('a', async () => {})).rejects.toMatchObject({ reason: 'own' });
    await expect(turns.run('b', async () => {})).rejects.toMatchObject({ reason: 'busy' });
    await waiting;
    first.state.end();
    await running;
    expect(await turns.run('b', async () => 'ok')).toBe('ok');
    await expect(turns.run('b', async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await turns.run('b', async () => 'free again')).toBe('free again');
    expect(new NoTurn('own').name).toBe('NoTurn');
  });

  it('an organization that used its time waits until some of it is back, the others do not', async () => {
    let now = 0;
    const turns = new Turns(limits(), () => now);
    const takes = (ms: number) => async () => { now += ms; };
    await turns.run('a', takes(45_000));
    // 45 s used, and half a second comes back every second.
    await expect(turns.run('a', takes(0))).rejects.toMatchObject({ reason: 'used', retryInMs: 30_000 });
    await turns.run('b', takes(0));
    // What must be done is done, and counted.
    await turns.run('a', takes(0), { must: true });
    now += 29_000;
    await expect(turns.run('a', takes(0))).rejects.toMatchObject({ reason: 'used', retryInMs: 1000 });
    now += 1001;
    await turns.run('a', takes(0));
    now += MINUTE;
    await turns.run('a', takes(29_000));
    await turns.run('a', takes(0));
  });

  it('looks at the time again when the turn comes', async () => {
    let now = 0;
    const turns = new Turns(limits({ places: 1 }), () => now);
    const first = held();
    const running = turns.run('a', first.work);
    const second = expect(turns.run('a', async () => {})).rejects.toMatchObject({ reason: 'used' });
    const other = turns.run('b', async () => 'ok');
    await settle();
    now = 80_000;
    first.state.end();
    await running;
    await second;
    expect(await other).toBe('ok');
  });
});
