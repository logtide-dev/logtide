/**
 * A thread that runs backtests: a few hundred milliseconds of arithmetic each,
 * which must not hold the thread that serves requests. It touches no database.
 */
import { parentPort } from 'node:worker_threads';
import { backtest } from './backtest.js';
import type { Sensitivity, Window } from './types.js';

export interface BacktestTask {
  id: number;
  windows: Window[];
  sensitivity: Sensitivity;
  timezone: string;
}

parentPort?.on('message', ({ id, windows, sensitivity, timezone }: BacktestTask) => {
  try {
    parentPort!.postMessage({ id, result: backtest(windows, sensitivity, timezone) });
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : 'Backtest failed' });
  }
});
