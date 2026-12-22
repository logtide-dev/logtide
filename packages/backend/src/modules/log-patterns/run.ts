// The grouping runs on a worker thread, never on the main one. The worker
// stops at its own budget; the hard limit here only guards against a thread
// that does not come back.

import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { PATTERN_BUDGET_MS } from './analyze.js';
import type { PatternsInput, PatternsOptions, PatternsResult } from './types.js';

/** Groupings running at once: each takes a core. */
const MAX_RUNNING = 2;
const MAX_WAITING = 20;
/** Past the budget: starting the thread, copying the sample and building the result. */
const GRACE_MS = 15_000;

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

let running = 0;
const waiting: (() => void)[] = [];

async function acquire(): Promise<void> {
  if (running < MAX_RUNNING) {
    running++;
    return;
  }
  if (waiting.length >= MAX_WAITING) {
    throw new PatternsBusyError('Too many pattern searches are running. Try again in a moment.', 429);
  }
  // The slot is handed over by release, `running` stays.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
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
  options: PatternsOptions & { hardLimitMs?: number } = {},
): Promise<PatternsResult> {
  const { hardLimitMs = (options.budgetMs ?? PATTERN_BUDGET_MS) + GRACE_MS, ...rest } = options;
  await acquire();
  try {
    return await new Promise<PatternsResult>((resolve, reject) => {
      const worker = startWorker({ input, options: rest });
      const done = (settle: () => void): void => {
        clearTimeout(timer);
        void worker.terminate();
        settle();
      };
      const timer = setTimeout(
        () => done(() => reject(new PatternsBusyError('Grouping the logs took too long. Narrow the time range and try again.', 503))),
        hardLimitMs,
      );
      worker.once('message', (result: PatternsResult) => done(() => resolve(result)));
      worker.once('error', (err) => done(() => reject(err)));
      worker.once('exit', (code) => done(() => reject(new Error(`Pattern worker exited with code ${code}`))));
    });
  } finally {
    release();
  }
}
