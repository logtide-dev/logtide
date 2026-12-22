/**
 * Lets exports be processed while the sum of their costs stays within a
 * budget, in the order they came; one that is larger than the budget runs alone.
 */
export class Turns {
  private used = 0;
  private waiting: Array<{ cost: number; start: (free: () => void) => void }> = [];

  constructor(private readonly budget: number) {}

  /** Resolves with what gives the turn back, or null if none came within `waitMs`. */
  take(cost: number, waitMs: number): Promise<(() => void) | null> {
    return new Promise((resolve) => {
      const entry = {
        cost,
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
