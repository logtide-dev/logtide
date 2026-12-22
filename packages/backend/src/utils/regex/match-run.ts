import { GrokPool, type Found } from '../../modules/log-pipeline/grok-pool.js';
import { regexStepBound } from './step-bound.js';

/**
 * Regular expressions written by the people who use LogTide, on the text of
 * logs. An expression that is plain (see step-bound.ts) runs on the event loop
 * as long as the text is short enough for it; any other runs on a thread, with
 * a limit on the time it takes.
 *
 * The code that uses the matches is synchronous. It asks a RegexRun for them,
 * and where they are not known yet it goes on without: the run notes what is
 * missing, `resolve` finds it on the threads, and the same work is done again.
 */

/** Steps one expression may take on one text on the event loop: a few milliseconds. */
const MAX_STEPS = 3_000_000;
/** One value on a thread. A loaded server must not make an ordinary rule look slow. */
const VALUE_MS = 250;
/** The same for a rule that was slow a short time ago. */
const LEASHED_VALUE_MS = 100;
const LEASH_MS = 5 * 60_000;
const MAX_LEASHED = 1_000;
/** What one batch may spend on values that do not finish. After it the others that need a thread are not tried. */
const WASTED_MS = 3_000;
/** All the expressions of one batch, waiting for a thread excluded. Large batches of ordinary logs stay far below. */
const BATCH_MS = 30_000;
/** A longer batch goes back in line after this, so that those of the others are never far. */
const TURN_MS = 500;
/** Work on the event loop before it is given back... */
const YIELD_MS = 10;
/** ...and within one log, before the rest of its expressions go to the threads. */
const MAX_LOG_MS = 25;

/** Masking and identifiers of what is being ingested. Threads start when an expression first needs one. */
export const ingestRegexPool = new GrokPool({ size: 2, suspendMs: 0 });

/** Pages that wait for an answer, and checks: they must not hold ingestion up. */
export const readerRegexPool = new GrokPool({ size: 2, suspendMs: 0, queueWaitMs: 15_000 });

export interface UserRegex {
  /** Stable name of the rule, for the notice about a slow one. */
  name: string;
  source: string;
  flags: string;
  /** What is asked of it: where the matches are, or their text. */
  find: 'places' | 'texts';
  /** Longest text it may read on the event loop. */
  mainUpTo: number;
}

/** Longest text a pattern may read on the event loop; -1 when it may read none there. */
export function mainThreadLength(source: string, flags: string): number {
  const bound = regexStepBound(source, flags);
  if (bound(0) > MAX_STEPS) return -1;
  let low = 0;
  let high = MAX_STEPS;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (bound(middle) <= MAX_STEPS) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** No thread was free in time: nothing is known about the text, and it can be tried again. */
export class RegexBusyError extends Error {
  constructor() {
    super('The server is busy, try again in a moment');
    this.name = 'RegexBusyError';
  }
}

/** Thrown by work that cannot go on without the matches it asked for. */
export class MatchesNeededError extends Error {
  constructor() {
    super('Matches are needed first');
    this.name = 'MatchesNeededError';
  }
}

/** The answer for one text: its matches, `slow` when the expression did not finish on it, `missing` when not known yet. */
export type Matches = Found | 'slow' | 'missing';

/** Rules that were slow, by organization, until when they get less time. */
const leashed = new Map<string, number>();

function leash(key: string): void {
  leashed.delete(key);
  if (leashed.size >= MAX_LEASHED) leashed.delete(leashed.keys().next().value!);
  leashed.set(key, Date.now() + LEASH_MS);
}

interface Asked {
  regex: UserRegex;
  known: Map<string, Found | 'slow'>;
  wanted: Set<string>;
}

export interface RegexRunOptions {
  pool?: GrokPool;
  /** Told once per `resolve` which rules did not finish, and on how many values. */
  onSlow?: (slow: Map<string, number>) => void;
}

/** The expressions of one batch of one organization. */
export class RegexRun {
  private readonly pool: GrokPool;
  private readonly asked = new Map<string, Asked>();
  private spentMs = 0;
  private wastedMs = 0;
  /** There was no thread once: the rest of the batch does not wait for one again. */
  private busy = false;
  private startedAt = performance.now();
  private late = false;
  private sinceClock = 0;
  private incomplete = false;
  private undo: Array<() => void> = [];

  constructor(
    private readonly organizationId: string,
    private readonly options: RegexRunOptions = {}
  ) {
    this.pool = options.pool ?? ingestRegexPool;
  }

  /** Whether the expression may read this text right here. */
  onMain(regex: UserRegex, text: string): boolean {
    return text.length <= regex.mainUpTo && !this.isLate(text.length);
  }

  /** What the threads found, for a text that is not `onMain`. */
  matches(regex: UserRegex, text: string): Matches {
    const { known, wanted } = this.entry(regex);
    const found = known.get(text);
    if (found !== undefined) return found;
    wanted.add(text);
    this.incomplete = true;
    return 'missing';
  }

  /** Asks for a text ahead of its use, when it is one for the threads. */
  want(regex: UserRegex, text: string): void {
    if (text.length <= regex.mainUpTo) return;
    const { known, wanted } = this.entry(regex);
    if (!known.has(text)) wanted.add(text);
  }

  /** Remembers how to take back a change, in case the work has to be done again. */
  onUndo(undo: () => void): void {
    this.undo.push(undo);
  }

  /**
   * Does `work` for every item, again for those that lacked some matches after
   * their changes are taken back. Returns the items whose work threw.
   */
  async each<T>(items: readonly T[], work: (item: T) => void): Promise<T[]> {
    const failed: T[] = [];
    let turnStartedAt = performance.now();
    for (let pending = items; pending.length > 0; ) {
      const again: T[] = [];
      for (const item of pending) {
        this.begin();
        if (this.startedAt - turnStartedAt >= YIELD_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          this.begin();
          turnStartedAt = this.startedAt;
        }
        try {
          work(item);
        } catch (err) {
          if (!(err instanceof MatchesNeededError)) {
            failed.push(item);
            continue;
          }
          this.incomplete = true;
        }
        if (!this.incomplete) continue;
        for (const undo of this.undo.reverse()) undo();
        again.push(item);
      }
      this.undo = [];
      if (again.length > 0) {
        await this.resolve();
        turnStartedAt = performance.now();
      }
      pending = again;
    }
    return failed;
  }

  /** One piece of work, done again until nothing is missing. */
  async one<T>(work: () => T): Promise<T> {
    for (;;) {
      this.begin();
      let result: T | undefined;
      try {
        result = work();
      } catch (err) {
        if (!(err instanceof MatchesNeededError)) throw err;
        this.incomplete = true;
      }
      if (!this.incomplete) return result as T;
      for (const undo of this.undo.reverse()) undo();
      await this.resolve();
    }
  }

  /** Before each piece of work that `each` does not do. */
  begin(): void {
    this.incomplete = false;
    this.undo = [];
    this.startedAt = performance.now();
    this.late = false;
  }

  /** For work that must stop here when something is missing. */
  need(): void {
    if (this.incomplete) throw new MatchesNeededError();
  }

  /** Finds what is missing. Throws RegexBusyError when there was no thread for it. */
  async resolve(): Promise<void> {
    const slow = new Map<string, number>();
    try {
      for (const asked of this.asked.values()) {
        if (asked.wanted.size > 0) await this.find(asked, slow);
      }
    } finally {
      if (slow.size > 0) this.options.onSlow?.(slow);
    }
  }

  private async find({ regex, known, wanted }: Asked, slow: Map<string, number>): Promise<void> {
    const key = JSON.stringify([this.organizationId, regex.flags, regex.source]);
    const notFinished = (texts: readonly string[]): void => {
      for (const text of texts) {
        known.set(text, 'slow');
        wanted.delete(text);
      }
      slow.set(regex.name, (slow.get(regex.name) ?? 0) + texts.length);
    };
    while (wanted.size > 0) {
      if (this.busy) throw new RegexBusyError();
      const values = [...wanted];
      const leftMs = BATCH_MS - this.spentMs;
      if (leftMs <= 0 || this.wastedMs >= WASTED_MS) return notFinished(values);
      const valueBudgetMs = (leashed.get(key) ?? 0) > Date.now() ? LEASHED_VALUE_MS : VALUE_MS;
      const result = await this.pool.run({
        organizationId: this.organizationId,
        source: regex.source,
        flags: regex.flags,
        find: regex.find,
        values,
        budgetMs: Math.min(TURN_MS, leftMs),
        valueBudgetMs,
      });
      this.spentMs += result.elapsedMs;
      result.found!.forEach((found, i) => {
        if (found === undefined) return;
        known.set(values[i], found);
        wanted.delete(values[i]);
      });
      if (result.outcome === 'ok') continue;
      if (result.outcome === 'timeout') {
        if (result.slowIndex === undefined) continue;
        leash(key);
        this.wastedMs += valueBudgetMs;
        const value = values[result.slowIndex];
        if (wanted.has(value)) notFinished([value]);
        continue;
      }
      if (result.outcome === 'invalid') return notFinished(values);
      this.busy = true;
    }
  }

  private entry(regex: UserRegex): Asked {
    const key = `${regex.find}/${regex.flags}/${regex.source}`;
    let asked = this.asked.get(key);
    if (!asked) this.asked.set(key, (asked = { regex, known: new Map(), wanted: new Set() }));
    return asked;
  }

  /**
   * Whether this log has taken so long that the rest of it goes to the threads.
   * The clock is read once in a few thousand characters, `length` of them now.
   */
  isLate(length: number): boolean {
    this.sinceClock += length + 50;
    if (this.sinceClock < 5_000) return this.late;
    this.sinceClock = 0;
    this.late = performance.now() - this.startedAt > MAX_LOG_MS;
    return this.late;
  }
}

/** The outcome of one expression on one text for a page or a check. */
export type TextMatches = { outcome: 'ok'; texts: string[] } | { outcome: 'slow' | 'busy' | 'invalid' };

/** The first `maxMatches` matches in a text, always on a thread. */
export async function findInText(
  organizationId: string,
  regex: { source: string; flags: string },
  text: string,
  maxMatches: number,
  limitMs = 1_000
): Promise<TextMatches> {
  const result = await readerRegexPool.run({
    organizationId,
    ...regex,
    find: 'texts',
    maxMatches,
    values: [text],
    budgetMs: limitMs,
    valueBudgetMs: limitMs,
  });
  const texts = result.found?.[0];
  if (texts) return { outcome: 'ok', texts: texts as string[] };
  if (result.outcome === 'timeout') return { outcome: 'slow' };
  return { outcome: result.outcome === 'invalid' ? 'invalid' : 'busy' };
}
