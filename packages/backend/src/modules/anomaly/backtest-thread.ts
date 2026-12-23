/** Runs backtests one after the other in their own thread. */
import { Worker } from 'node:worker_threads';
import type { Backtest } from './backtest.js';
import type { Sensitivity, Window } from './types.js';

const TIMEOUT_MS = 20_000;

let worker: Worker | null = null;
let queue: Promise<unknown> = Promise.resolve();
let ids = 0;

/** Compiled, it is a file next to this one. From TypeScript (development, tests) tsx has to load it. */
function start(): Worker {
  const typescript = import.meta.url.endsWith('.ts');
  const file = new URL(typescript ? './backtest-worker.ts' : './backtest-worker.js', import.meta.url);
  const viaTsx = `import('tsx/esm/api').then(({ register }) => { register(); return import(${JSON.stringify(file.href)}); })`;
  const created = new Worker(typescript ? viaTsx : file, {
    eval: typescript,
    env: typescript ? { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR } : {},
  });
  created.unref();
  // Between two backtests nobody else listens, and an error nobody hears ends the process.
  created.on('error', (error) => {
    console.error('[VolumeDetector] backtest thread failed:', error instanceof Error ? error.message : error);
  });
  created.once('exit', () => {
    if (worker === created) worker = null;
  });
  return created;
}

async function run(windows: Window[], sensitivity: Sensitivity, timezone: string): Promise<Backtest> {
  const thread = (worker ??= start());
  const id = ++ids;
  let timer: NodeJS.Timeout | undefined;
  let onMessage!: (answer: { id: number; result?: Backtest; error?: string }) => void;
  let onFailure!: () => void;
  try {
    return await new Promise<Backtest>((resolve, reject) => {
      onMessage = (answer) => {
        if (answer.id !== id) return;
        if (answer.result) resolve(answer.result);
        else reject(new Error(answer.error));
      };
      onFailure = () => reject(new Error('The backtest thread stopped'));
      timer = setTimeout(() => {
        void thread.terminate();
        reject(new Error('The backtest took too long'));
      }, TIMEOUT_MS);
      // A rejection here must not leave the process waiting for a dead thread.
      thread.on('message', onMessage);
      thread.once('error', onFailure);
      thread.once('exit', onFailure);
      thread.ref();
      thread.postMessage({ id, windows, sensitivity, timezone });
    });
  } finally {
    clearTimeout(timer);
    thread.off('message', onMessage);
    thread.off('error', onFailure);
    thread.off('exit', onFailure);
    thread.unref();
  }
}

export function backtestInThread(windows: Window[], sensitivity: Sensitivity, timezone: string): Promise<Backtest> {
  const next = queue.then(() => run(windows, sensitivity, timezone));
  queue = next.catch(() => undefined);
  return next;
}
