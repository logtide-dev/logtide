/**
 * The line for the few places of slow rules. The rules that worked most recently go first, for
 * half of the time: after an outage, also one of a part of the storage, healthy rules are marked
 * as slow too. They are quick again and all pass in moments, without waiting for the rules that
 * never work. The other half goes first come first served, so nobody waits forever.
 */
export class SlowLine {
  private free: number;
  private readonly waiting: Array<{ workedAt: number; start: () => void }> = [];
  /** Time given to the most recent ones since somebody was served in the order of the line. */
  private recentMs = 0;

  constructor(
    places: number,
    private readonly shareMs = 30_000
  ) {
    this.free = Math.max(1, places);
  }

  /** `turn` in a place; `workedAt` is when its next rule worked last, 0 for never. */
  async run<T>(workedAt: number, turn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((start) => this.waiting.push({ workedAt, start }));
    const startedAt = performance.now();
    try {
      return await turn();
    } finally {
      if (workedAt > 0) this.recentMs += performance.now() - startedAt;
      const next = this.next();
      if (next) next.start();
      else this.free++;
    }
  }

  private next() {
    if (this.waiting.length === 0) return undefined;
    let index = 0;
    if (this.recentMs >= this.shareMs) {
      this.recentMs = 0;
    } else {
      this.waiting.forEach((one, i) => {
        if (one.workedAt > this.waiting[index].workedAt) index = i;
      });
    }
    return this.waiting.splice(index, 1)[0];
  }
}
