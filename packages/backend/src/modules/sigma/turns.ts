/**
 * The line for heavy work: few at once in the process, one per organization,
 * and only so much time a minute for each. Who used the least goes first, so
 * two organizations cannot keep all the places.
 */

export type NoTurnReason =
  /** The organization has one of these already, or too many waiting. */
  | 'own'
  /** No place in time. */
  | 'busy'
  /** The organization used its time. */
  | 'used';

export class NoTurn extends Error {
  constructor(readonly reason: NoTurnReason, readonly retryInMs = 0) {
    super({ own: 'The organization already has one', busy: 'No place in time', used: 'The organization used its time' }[reason]);
    this.name = 'NoTurn';
  }
}

export interface TurnLimits {
  places: number;
  waitMs: number;
  /** Waiting at once for one organization. */
  waitingEach: number;
  /** Running time of one organization in a minute. Turns end what they started, and the excess is paid back. */
  allowanceMs: number;
}

export interface TurnOptions {
  /** Refused while the organization has another of the same kind, instead of waiting for it. */
  alone?: string;
  /** Work somebody else's request depends on: it waits, but its organization is never told no. */
  must?: boolean;
}

interface Waiting extends TurnOptions {
  organization: string;
  go: () => void;
  refuse: (error: NoTurn) => void;
}

const MINUTE_MS = 60_000;

export class Turns {
  /** What each organization is running. */
  private readonly running = new Map<string, TurnOptions>();
  private readonly line: Waiting[] = [];
  /** Time used and not yet paid back, which goes down as time passes. */
  private readonly used = new Map<string, { ms: number; at: number }>();

  constructor(private readonly limits: TurnLimits, private readonly now: () => number = Date.now) {}

  async run<T>(organization: string, work: () => Promise<T>, options: TurnOptions = {}): Promise<T> {
    if (!options.must) this.admit(organization, options);
    await this.wait(organization, options);
    const started = this.now();
    try {
      return await work();
    } finally {
      this.charge(organization, this.now() - started);
      this.running.delete(organization);
      this.next();
    }
  }

  private admit(organization: string, { alone }: TurnOptions): void {
    const waiting = this.line.filter((w) => w.organization === organization);
    const own = [this.running.get(organization), ...waiting];
    if (alone !== undefined && own.some((turn) => turn?.alone === alone)) throw new NoTurn('own');
    if (waiting.length >= this.limits.waitingEach) throw new NoTurn('own');
    this.assertTimeLeft(organization);
  }

  private assertTimeLeft(organization: string): void {
    const over = this.usedBy(organization) - this.limits.allowanceMs;
    if (over >= 0) throw new NoTurn('used', Math.max(1000, (over * MINUTE_MS) / this.limits.allowanceMs));
  }

  private usedBy(organization: string): number {
    const known = this.used.get(organization);
    if (!known) return 0;
    return Math.max(0, known.ms - ((this.now() - known.at) * this.limits.allowanceMs) / MINUTE_MS);
  }

  private charge(organization: string, ms: number): void {
    this.used.set(organization, { ms: this.usedBy(organization) + ms, at: this.now() });
    if (this.used.size <= 1000) return;
    for (const id of this.used.keys()) if (this.usedBy(id) === 0) this.used.delete(id);
  }

  private wait(organization: string, options: TurnOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const leave = () => {
        clearTimeout(timer);
        this.line.splice(this.line.indexOf(waiting), 1);
      };
      const waiting: Waiting = {
        ...options,
        organization,
        go: () => {
          leave();
          this.running.set(organization, options);
          resolve();
        },
        refuse: (error) => {
          leave();
          reject(error);
        },
      };
      const timer = setTimeout(() => waiting.refuse(new NoTurn('busy')), this.limits.waitMs);
      this.line.push(waiting);
      this.next();
    });
  }

  private next(): void {
    while (this.running.size < this.limits.places) {
      const first = this.line
        .filter((w) => !this.running.has(w.organization))
        .reduce<Waiting | null>((best, w) => (!best || this.usedBy(w.organization) < this.usedBy(best.organization) ? w : best), null);
      if (!first) return;
      try {
        // What ran while it waited may have taken all there was.
        if (!first.must) this.assertTimeLeft(first.organization);
        first.go();
      } catch (error) {
        first.refuse(error as NoTurn);
      }
    }
  }
}
