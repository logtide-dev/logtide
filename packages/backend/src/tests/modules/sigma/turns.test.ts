import { describe, it, expect } from 'vitest';
import { NoTurn, Turns } from '../../../modules/sigma/turns.js';

describe('turns', () => {
  it('lets every organization pass, however eager two of them are', async () => {
    const turns = new Turns(2, 1000);
    const order: string[] = [];
    const once = (name: string) => turns.run(name, async () => { order.push(name); await new Promise((r) => setTimeout(r, 5)); });
    const eager = async (name: string) => { for (let i = 0; i < 5; i++) await once(name); };
    await Promise.all([eager('a'), eager('b'), once('c')]);
    expect(order.indexOf('c')).toBeLessThanOrEqual(3);
    expect(order).toHaveLength(11);
  });

  it('gives one to each organization, and gives up waiting', async () => {
    const turns = new Turns(1, 20);
    let end = () => {};
    const first = turns.run('a', () => new Promise<void>((resolve) => { end = resolve; }));
    await expect(turns.run('a', async () => {})).rejects.toMatchObject({ reason: 'own' });
    await expect(turns.run('b', async () => {})).rejects.toMatchObject({ reason: 'busy' });
    end();
    await first;
    expect(await turns.run('b', async () => 'ok')).toBe('ok');
    await expect(turns.run('b', async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await turns.run('b', async () => 'free again')).toBe('free again');
    expect(new NoTurn('own').name).toBe('NoTurn');
  });
});
