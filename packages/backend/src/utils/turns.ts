import { performance } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';

/** Longest stretch a long piece of work keeps the others waiting. */
const SLICE_MS = 10;

/** For a long loop: gives way to other work once the current stretch has lasted long enough. */
export const takingTurns = () => {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < SLICE_MS) return;
    await nextTurn();
    since = performance.now();
  };
};
