import { describe, it, expect } from 'vitest';
import { PatternsBusyError, withPatternSlot } from '../../../modules/log-patterns/run.js';

// The few places of the pattern searches are shared between organizations.

/** Searches that end when told to, and the order in which they started. */
function searches() {
  const started: string[] = [];
  const running: Array<{ owner: string; end: () => void }> = [];
  const ask = (owner: string) => {
    const outcome = withPatternSlot({ owner }, () => {
      started.push(owner);
      return new Promise<void>((resolve) => {
        const entry = {
          owner,
          end: () => {
            running.splice(running.indexOf(entry), 1);
            resolve();
          },
        };
        running.push(entry);
      });
    }).then(
      () => 'done',
      (error) => error,
    );
    return outcome;
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  /** Ends everything, also what starts meanwhile. */
  const drain = async () => {
    await tick();
    while (running.length > 0) {
      running[0].end();
      await tick();
    }
  };
  return { ask, started, running, tick, drain };
}

describe('pattern search places', () => {
  it('lets one organization alone use two places and queue a third', async () => {
    const s = searches();
    const all = [s.ask('a'), s.ask('a'), s.ask('a')];
    await s.tick();
    expect(s.started).toEqual(['a', 'a']);
    expect(await s.ask('a')).toBeInstanceOf(PatternsBusyError);
    await s.drain();
    expect(await Promise.all(all)).toEqual(['done', 'done', 'done']);
  });

  it('gives another organization a place when two hold them all, and serves it next', async () => {
    const s = searches();
    const first = [s.ask('a'), s.ask('a'), s.ask('a'), s.ask('b'), s.ask('b'), s.ask('b')];
    await s.tick();
    const newcomer = s.ask('c');
    await s.tick();

    // One queued search of those with several gave up its place.
    const settled = await Promise.race([Promise.any(first), s.tick().then(() => 'none')]);
    expect(settled).toBeInstanceOf(PatternsBusyError);

    // The next two places go to the two without one, not to a second search of the same.
    s.running[0].end();
    await s.tick();
    s.running[0].end();
    await s.tick();
    expect(s.started.slice(2).sort()).toEqual(['b', 'c']);
    await s.drain();
    expect(await newcomer).toBe('done');
  });

  it('refuses a newcomer only when every queued place is the one place of its organization', async () => {
    const s = searches();
    const all = ['a', 'b', 'c', 'd', 'e', 'f'].map(s.ask);
    await s.tick();
    expect(await s.ask('g')).toBeInstanceOf(PatternsBusyError);
    await s.drain();
    expect(await Promise.all(all)).toEqual(Array(6).fill('done'));
  });
});
