/** Starts the thread that reads a source, and ends it, whatever it is doing, when its time is up. */

import { Worker } from 'node:worker_threads';
import { SourceError } from './errors.js';
import { SOURCE_LIMITS, WORKER_HEAP_MB, WORKER_YOUNG_HEAP_MB } from './limits.js';
import type { CompareWith } from './reading.js';
import type { SourceAnswer, SourceContent, SourceTask } from './source-worker.js';

/** Compiled, it is a file next to this one. From TypeScript (development, tests) tsx has to load it. */
function startWorker(task: SourceTask): Worker {
  const typescript = import.meta.url.endsWith('.ts');
  const file = new URL(typescript ? './source-worker.ts' : './source-worker.js', import.meta.url);
  const viaTsx = `import('tsx/esm/api').then(({ register }) => { register(); return import(${JSON.stringify(file.href)}); })`;
  return new Worker(typescript ? viaTsx : file, {
    eval: typescript,
    workerData: task,
    // The variables of the process hold secrets that have no use here.
    env: typescript ? { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR } : {},
    resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: WORKER_YOUNG_HEAP_MB },
    // Whatever is printed there could repeat what a server said.
    stdout: true,
    stderr: true,
  });
}

export async function readSource(
  task: SourceTask,
  options: { timeoutMs?: number; compareWith?: CompareWith } = {}
): Promise<SourceContent> {
  const worker = startWorker(task);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<SourceContent>((resolve, reject) => {
      timer = setTimeout(() => reject(new SourceError('TIMEOUT')), options.timeoutMs ?? SOURCE_LIMITS.totalMs);
      worker.on('message', (answer: SourceAnswer) => {
        if (answer.step === 'done') resolve(answer.content);
        else if (answer.step === 'failed') reject(new SourceError(answer.code));
        else if (options.compareWith) options.compareWith(answer.sigmaIds).then((input) => worker.postMessage(input), reject);
        else reject(new SourceError('INTERNAL'));
      });
      worker.once('error', (error: NodeJS.ErrnoException) =>
        reject(new SourceError(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'REPOSITORY_TOO_LARGE' : 'INTERNAL'))
      );
      worker.once('exit', () => reject(new SourceError('INTERNAL')));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
