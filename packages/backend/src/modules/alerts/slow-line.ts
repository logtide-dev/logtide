/**
 * The line for the few places of slow rules. Every second place goes to whoever worked most
 * recently: after an outage healthy rules are marked as slow too, and must not wait for all
 * the rules that never work. The others go first come first served, so nobody waits forever.
 */
export class SlowLine {
  private free: number;
  private readonly waiting: Array<{ workedAt: number; start: () => void }> = [];
  private recentFirst = true;

  constructor(places: number) {
    this.free = Math.max(1, places);
  }

  /** `turn` in a place; `workedAt` is when its next rule worked last, 0 for never. */
  async run<T>(workedAt: number, turn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((start) => this.waiting.push({ workedAt, start }));
    try {
      return await turn();
    } finally {
      const next = this.next();
      if (next) next.start();
      else this.free++;
    }
  }

  private next() {
    if (this.waiting.length === 0) return undefined;
    let index = 0;
    if (this.recentFirst) {
      this.waiting.forEach((one, i) => {
        if (one.workedAt > this.waiting[index].workedAt) index = i;
      });
    }
    this.recentFirst = !this.recentFirst;
    return this.waiting.splice(index, 1)[0];
  }
}
