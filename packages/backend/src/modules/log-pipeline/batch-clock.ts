import { BATCH_BUDGET_MS, YIELD_EVERY_LOGS, YIELD_EVERY_MS } from './limits.js';

/**
 * Execution time of one batch: its own turns on the event loop plus the grok
 * threads. What other work does in between is not charged to it.
 */
export class BatchClock {
  private turnStartedAt = performance.now();
  private logsThisTurn = 0;

  /** `spentMs`: time the batch used before, `waitedMs`: spent waiting for a grok thread. */
  constructor(
    private spentMs = 0,
    public waitedMs = 0
  ) {}

  usedMs(): number {
    return this.spentMs + performance.now() - this.turnStartedAt;
  }

  leftMs(): number {
    return BATCH_BUDGET_MS - this.usedMs();
  }

  /** To call before each log handled on this thread: true when it is time to `giveWay`. */
  isTurnOver(): boolean {
    const over =
      this.logsThisTurn >= YIELD_EVERY_LOGS || performance.now() - this.turnStartedAt >= YIELD_EVERY_MS;
    if (!over) this.logsThisTurn++;
    return over;
  }

  async giveWay(): Promise<void> {
    await this.pause(() => new Promise<void>((resolve) => setImmediate(resolve)));
    this.logsThisTurn = 1;
  }

  /** Runs something this batch waits for without using the event loop itself. */
  async pause<T>(work: () => Promise<T>): Promise<T> {
    this.spentMs = this.usedMs();
    try {
      return await work();
    } finally {
      this.turnStartedAt = performance.now();
      this.logsThisTurn = 0;
    }
  }

  charge(ms: number): void {
    this.spentMs += ms;
  }
}
