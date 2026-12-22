/**
 * Runs the work of rule-tasks.ts in threads of its own: a rule may take a
 * quarter of a second on one log, which must not hold the thread that serves
 * everybody's requests. Each thread does one task at a time and ends after a
 * rest; how many there are is up to who asks (rule-trials.ts).
 */

import { Worker } from 'node:worker_threads';
import { Refused } from './refused.js';
import type { RuleTaskInput, RuleTaskKind, RuleTaskOutput } from './rule-tasks.js';

/** A task that has not answered by then is stopped with its thread. Tasks stop by themselves well before. */
export const TASK_LIMIT_MS = 45_000;
/** A thread without work gives its memory and connections back after this long. */
const REST_MS = 60_000;
const HEAP_MB = 512;

export type RuleTaskRequest = { kind: RuleTaskKind; input: unknown } | 'end';
export type RuleTaskAnswer =
  | { result: unknown }
  | { refused: { status: number; body: Record<string, unknown> } }
  | { error: string };

interface RuleThread {
  worker: Worker;
  /** Who waits for the answer of the task it is doing. */
  asked: { answer: (answer: RuleTaskAnswer) => void; stopped: () => void } | null;
  gone: boolean;
  rest?: NodeJS.Timeout;
}

const resting: RuleThread[] = [];

/** Compiled, it is a file next to this one. From TypeScript (development, tests) tsx has to load it. */
function start(): RuleThread {
  const typescript = import.meta.url.endsWith('.ts');
  const file = new URL(typescript ? './rule-worker.ts' : './rule-worker.js', import.meta.url);
  const viaTsx = `import('tsx/esm/api').then(({ register }) => { register(); return import(${JSON.stringify(file.href)}); })`;
  const worker = new Worker(typescript ? viaTsx : file, {
    eval: typescript,
    // It reads the database. The write buffer belongs to the process: a second one would take its records.
    env: { ...process.env, LOGTIDE_RULE_THREAD: '1', RESERVOIR_BUFFER_ENABLED: 'false' },
    resourceLimits: { maxOldGenerationSizeMb: HEAP_MB },
  });
  worker.unref();
  const thread: RuleThread = { worker, asked: null, gone: false };
  const stopped = () => {
    thread.gone = true;
    clearTimeout(thread.rest);
    if (resting.includes(thread)) resting.splice(resting.indexOf(thread), 1);
    thread.asked?.stopped();
  };
  worker.on('message', (answer: RuleTaskAnswer) => thread.asked?.answer(answer));
  // Heard at rest too: an error nobody hears ends the process.
  worker.on('error', (error) => {
    console.error('[Sigma] The thread that tries rules failed:', error instanceof Error ? error.message : error);
    stopped();
  });
  worker.on('exit', stopped);
  return thread;
}

function putToRest(thread: RuleThread): void {
  thread.worker.unref();
  if (thread.gone) return;
  resting.push(thread);
  thread.rest = setTimeout(() => {
    resting.splice(resting.indexOf(thread), 1);
    thread.worker.postMessage('end' satisfies RuleTaskRequest);
  }, REST_MS);
  thread.rest.unref();
}

export async function runInRuleThread<K extends RuleTaskKind>(
  kind: K,
  input: RuleTaskInput<K>,
  limitMs: number = TASK_LIMIT_MS
): Promise<RuleTaskOutput<K>> {
  const thread = resting.pop() ?? start();
  clearTimeout(thread.rest);
  thread.worker.ref();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<RuleTaskOutput<K>>((resolve, reject) => {
      thread.asked = {
        answer: (answer) => {
          if ('result' in answer) resolve(answer.result as RuleTaskOutput<K>);
          else if ('refused' in answer) reject(new Refused(answer.refused.status, answer.refused.body));
          else reject(new Error(answer.error));
        },
        stopped: () => reject(new Refused(503, { error: 'Trying the rule stopped before the end. Try it on fewer logs.' })),
      };
      timer = setTimeout(() => {
        thread.gone = true;
        void thread.worker.terminate();
        reject(new Refused(503, { error: 'Trying the rule took too long. Try it on fewer logs.' }));
      }, limitMs);
      thread.worker.postMessage({ kind, input } satisfies RuleTaskRequest);
    });
  } finally {
    clearTimeout(timer);
    thread.asked = null;
    putToRest(thread);
  }
}
