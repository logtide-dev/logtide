/**
 * Lets exports be processed while the sum of their costs stays within a
 * budget, in the order they came; one that is larger than the budget runs alone.
 */
export class Turns {
  private used = 0;
  private waiting: Array<{ cost: number; start: (free: () => void) => void }> = [];

  constructor(private readonly budget: number) {}

  get idle(): boolean {
    return this.used === 0 && this.waiting.length === 0;
  }

  /** Resolves with what gives the turn back, or null if none came within `waitMs`. */
  take(cost: number, waitMs: number): Promise<(() => void) | null> {
    return new Promise((resolve) => {
      const entry = {
        // Whole numbers: fractions added and taken away do not come back to
        // zero, and what is over the budget runs only at zero.
        cost: Math.ceil(cost),
        start: (free: () => void) => {
          clearTimeout(timer);
          resolve(free);
        },
      };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(entry), 1);
        resolve(null);
        this.next();
      }, waitMs);
      this.waiting.push(entry);
      this.next();
    });
  }

  fits(cost: number): boolean {
    return this.used === 0 || this.used + cost <= this.budget;
  }

  /** Counts a cost without waiting for room; returns what gives it back. */
  hold(amount: number): () => void {
    const cost = Math.ceil(amount);
    this.used += cost;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.used -= cost;
      this.next();
    };
  }

  private next(): void {
    while (this.waiting.length > 0 && (this.used === 0 || this.used + this.waiting[0].cost <= this.budget)) {
      const { cost, start } = this.waiting.shift()!;
      this.used += cost;
      let taken = true;
      start(() => {
        if (!taken) return;
        taken = false;
        this.used -= cost;
        this.next();
      });
    }
  }
}

/** A Turns for each key, dropped when nothing of the key holds or waits. */
export class KeyedTurns {
  private readonly turns = new Map<string, Turns>();

  constructor(private readonly budget: number) {}

  async take(key: string, waitMs: number, cost = 1): Promise<(() => void) | null> {
    let turns = this.turns.get(key);
    if (!turns) this.turns.set(key, (turns = new Turns(this.budget)));
    const free = await turns.take(cost, waitMs);
    const tidy = () => {
      if (turns.idle) this.turns.delete(key);
    };
    if (!free) {
      tidy();
      return null;
    }
    return () => {
      free();
      tidy();
    };
  }
}
