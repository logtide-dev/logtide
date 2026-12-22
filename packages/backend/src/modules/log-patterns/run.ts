// The grouping runs on a worker thread, never on the main one. The worker
// stops at its own budget; the hard limit here only guards against a thread
// that does not come back.

import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { PATTERN_BUDGET_MS } from './analyze.js';
import type { PatternsInput, PatternsOptions, PatternsResult } from './types.js';

/**
 * Searches sampling and grouping at once: each holds its samples (tens of
 * megabytes) and takes a core, so the slot is taken before anything is read.
 */
const MAX_RUNNING = 2;
const MAX_WAITING = 4;
/** Running and waiting of one organization: one cannot take every place. */
const MAX_PER_OWNER = 3;
/** Past the budget: starting the thread, copying the sample and building the result. */
const GRACE_MS = 10_000;

/** 429 when too many are waiting, 503 when one took too long. */
export class PatternsBusyError extends Error {
  constructor(
    message: string,
    readonly statusCode: 429 | 503,
  ) {
    super(message);
    this.name = 'PatternsBusyError';
  }
}

/** The client that asked is gone: nothing left to do. */
export class PatternsCancelledError extends Error {
  constructor() {
    super('The request was cancelled');
    this.name = 'PatternsCancelledError';
  }
}

interface Waiting {
  owner: string;
  grant: () => void;
  /** Gives the place up to an organization that has none. */
  evict: () => void;
}

let running = 0;
const waiting: Waiting[] = [];
/** Places of an organization, running and waiting, and the running ones alone. */
const held = new Map<string, number>();
const active = new Map<string, number>();

const TOO_MANY = 'Too many pattern searches are running. Try again in a moment.';

function add(counts: Map<string, number>, owner: string, by: number): void {
  const next = (counts.get(owner) ?? 0) + by;
  if (next > 0) counts.set(owner, next);
  else counts.delete(owner);
}

async function acquire(owner: string, signal: AbortSignal | undefined): Promise<void> {
  if (running < MAX_RUNNING) {
    running++;
    add(active, owner, 1);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const remove = (): void => {
      waiting.splice(waiting.indexOf(entry), 1);
      signal?.removeEventListener('abort', leave);
    };
    const leave = (): void => {
      remove();
      reject(new PatternsCancelledError());
    };
    const entry: Waiting = {
      owner,
      // The slot is handed over by release, `running` stays.
      grant: () => {
        remove();
        add(active, owner, 1);
        resolve();
      },
      evict: () => {
        remove();
        reject(new PatternsBusyError(TOO_MANY, 429));
      },
    };
    waiting.push(entry);
    signal?.addEventListener('abort', leave, { once: true });
  });
}

/** An organization with nothing running goes first, and not the one that just ran. */
function release(owner: string): void {
  add(active, owner, -1);
  const next =
    waiting.find((w) => w.owner !== owner && !active.has(w.owner)) ??
    waiting.find((w) => !active.has(w.owner)) ??
    waiting[0];
  if (next) next.grant();
  else running--;
}

/**
 * With every place taken, an organization that has none gets one from the
 * latest waiting search of an organization that holds several.
 */
function makeRoom(owner: string): boolean {
  if (running < MAX_RUNNING || waiting.length < MAX_WAITING) return true;
  if (held.has(owner)) return false;
  const spare = [...waiting].reverse().find((w) => held.get(w.owner)! > 1);
  spare?.evict();
  return spare !== undefined;
}

/** Runs `work` (sampling and grouping) in one of the few slots. */
export async function withPatternSlot<T>(
  { owner, signal }: { owner: string; signal?: AbortSignal },
  work: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw new PatternsCancelledError();
  if ((held.get(owner) ?? 0) >= MAX_PER_OWNER || !makeRoom(owner)) {
    throw new PatternsBusyError(TOO_MANY, 429);
  }
  add(held, owner, 1);
  try {
    await acquire(owner, signal);
    try {
      return await work();
    } finally {
      release(owner);
    }
  } finally {
    add(held, owner, -1);
  }
}

function startWorker(data: { input: PatternsInput; options: PatternsOptions }): Worker {
  if (!import.meta.url.endsWith('.ts')) return new Worker(new URL('./worker.js', import.meta.url), { workerData: data });
  // TypeScript sources (dev, tests): the thread registers tsx before loading them.
  const tsx = createRequire(import.meta.url).resolve('tsx/esm/api');
  return new Worker(
    'const { workerData } = require("node:worker_threads");' +
      `require(${JSON.stringify(tsx)}).register(); import(workerData.url);`,
    { eval: true, workerData: { ...data, url: new URL('./worker.ts', import.meta.url).href } },
  );
}

export async function runPatterns(
  input: PatternsInput,
  options: PatternsOptions & { hardLimitMs?: number; signal?: AbortSignal } = {},
): Promise<PatternsResult> {
  const { hardLimitMs = (options.budgetMs ?? PATTERN_BUDGET_MS) + GRACE_MS, signal, ...rest } = options;
  if (signal?.aborted) throw new PatternsCancelledError();
  return new Promise<PatternsResult>((resolve, reject) => {
    const worker = startWorker({ input, options: rest });
    const done = (settle: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      void worker.terminate();
      settle();
    };
    const cancel = (): void => done(() => reject(new PatternsCancelledError()));
    const timer = setTimeout(
      () => done(() => reject(new PatternsBusyError('Grouping the logs took too long. Narrow the time range and try again.', 503))),
      hardLimitMs,
    );
    signal?.addEventListener('abort', cancel, { once: true });
    worker.once('message', (result: PatternsResult) => done(() => resolve(result)));
    worker.once('error', (err) => done(() => reject(err)));
    worker.once('exit', (code) => done(() => reject(new Error(`Pattern worker exited with code ${code}`))));
  });
}
