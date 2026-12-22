/**
 * What a place is given for: to who worked most recently, or to who has waited longest. Whoever
 * gets it takes its own next rule in the same way.
 */
export type Turn = 'recent' | 'oldest';

/**
 * The line for the few places of slow rules. The rules that worked most recently go first, for
 * half of the time: after an outage, also one of a part of the storage, healthy rules are marked
 * as slow too. They are quick again and all pass in moments, without waiting for the rules that
 * never work. The other half goes first come first served, so nobody waits forever.
 */
export class SlowLine {
  private free: number;
  private readonly waiting: Array<{ rank: () => number; start: (turn: Turn) => void }> = [];
  /** Time given to the most recent ones since somebody was served in the order of the line. */
  private recentMs = 0;

  constructor(
    places: number,
    private readonly shareMs = 30_000
  ) {
    this.free = Math.max(1, places);
  }

  /** `work` in a place. `rank` is asked when a place is free, so what joins meanwhile counts; higher is more recent. */
  async run<T>(rank: () => number, work: (turn: Turn) => Promise<T>): Promise<T> {
    let turn: Turn = 'recent';
    if (this.free > 0) this.free--;
    else turn = await new Promise<Turn>((start) => this.waiting.push({ rank, start }));
    const startedAt = performance.now();
    try {
      return await work(turn);
    } finally {
      if (turn === 'recent') this.recentMs += performance.now() - startedAt;
      this.giveOn();
    }
  }

  private giveOn(): void {
    if (this.waiting.length === 0) {
      this.free++;
      return;
    }
    if (this.recentMs >= this.shareMs) {
      this.recentMs = 0;
      this.waiting.shift()!.start('oldest');
      return;
    }
    const ranks = this.waiting.map((one) => one.rank());
    this.waiting.splice(ranks.indexOf(Math.max(...ranks)), 1)[0].start('recent');
  }
}
