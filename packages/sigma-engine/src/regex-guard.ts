/**
 * Time-boxed regex execution for user-supplied Sigma `|re` patterns.
 *
 * A static check (safe-regex2) cannot prove a pattern safe: overlapping
 * alternations such as `(a|aa)+$` pass it and still backtrack exponentially.
 * Instead every test runs in a dedicated worker thread and the calling thread
 * waits on a SharedArrayBuffer with a hard deadline (Atomics.wait). When the
 * deadline passes the worker is terminated and the pattern is blacklisted, so
 * a hostile pattern costs the main thread at most REGEX_TIME_BUDGET_MS once
 * and never blocks the event loop again. A timed out pattern never matches.
 *
 * The same code path serves the preview endpoint (API process) and ingest-time
 * matching (worker process). In a browser regex-guard.browser.ts takes its place.
 */

import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import { REGEX_TIME_BUDGET_MS, clearPoisoned, isBlocked, poison, poisonKey } from './regex-poison.js';

export { POISON_TTL_MS, REGEX_TIME_BUDGET_MS, isRegexPoisoned, withRegexScope } from './regex-poison.js';

const WORKER_START_BUDGET_MS = 5_000;

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const ctl = new Int32Array(workerData.sab);
const cache = new Map();
parentPort.on('message', (m) => {
  let result = 0;
  try {
    const key = m.flags + '/' + m.pattern;
    let re = cache.get(key);
    if (re === undefined) {
      re = new RegExp(m.pattern, m.flags);
      if (cache.size >= 1000) cache.clear();
      cache.set(key, re);
    }
    if (m.compileOnly) {
      result = 1;
    } else if (m.groups) {
      const r = re.exec(m.value);
      result = r ? 1 : 0;
      // Posted before the notify below, so the caller can read it synchronously.
      workerData.port.postMessage(r ? Object.assign({}, r.groups) : null);
    } else {
      result = re.test(m.value) ? 1 : 0;
    }
  } catch (e) {
    result = 2;
    if (m.groups) workerData.port.postMessage(null);
  }
  Atomics.store(ctl, 1, result);
  Atomics.store(ctl, 0, 1);
  Atomics.notify(ctl, 0);
});
Atomics.store(ctl, 0, 1);
Atomics.notify(ctl, 0);
`;

let worker: Worker | null = null;
let ctl: Int32Array | null = null;
let groupsPort: MessagePort | null = null;

function startWorker(): boolean {
  try {
    const sab = new SharedArrayBuffer(8);
    const view = new Int32Array(sab);
    const channel = new MessageChannel();
    const w = new Worker(WORKER_SOURCE, {
      eval: true,
      // Options of this process, such as --input-type=module, would keep the worker from starting.
      execArgv: [],
      workerData: { sab, port: channel.port2 },
      transferList: [channel.port2],
    });
    w.unref();
    channel.port1.unref();
    w.on('error', () => {
      if (worker === w) {
        worker = null;
        ctl = null;
      }
    });
    w.on('exit', () => {
      if (worker === w) {
        worker = null;
        ctl = null;
      }
    });
    // Ready handshake: the worker flips ctl[0] once its message handler is set.
    if (Atomics.wait(view, 0, 0, WORKER_START_BUDGET_MS) === 'timed-out') {
      void w.terminate();
      return false;
    }
    Atomics.store(view, 0, 0);
    worker = w;
    ctl = view;
    groupsPort = channel.port1;
    return true;
  } catch {
    return false;
  }
}

function killWorker(): void {
  const w = worker;
  worker = null;
  ctl = null;
  if (groupsPort) groupsPort.close();
  groupsPort = null;
  if (w) void w.terminate();
}

/**
 * Test `value` against `/pattern/flags` within the time budget.
 * Returns false when the pattern is invalid, previously timed out, or times
 * out now (in which case it is blacklisted).
 */
export function boundedRegexTest(
  pattern: string,
  flags: string,
  value: string,
  budgetMs: number = REGEX_TIME_BUDGET_MS,
  scope?: string
): boolean {
  const key = poisonKey(pattern, flags, scope);
  if (isBlocked(key, value)) return false;
  if (!worker || !ctl) {
    if (!startWorker() || !worker || !ctl) return false;
  }
  const w = worker;
  const view = ctl;
  Atomics.store(view, 0, 0);
  w.postMessage({ pattern, flags, value });
  if (Atomics.wait(view, 0, 0, budgetMs) === 'timed-out') {
    poison(key, value);
    killWorker();
    return false;
  }
  return Atomics.load(view, 1) === 1;
}

/**
 * Run `/pattern/flags` once against `value` within the time budget and return
 * its named groups (an empty object when it matches without any).
 * Returns null when there is no match, the pattern is invalid, previously
 * timed out, or times out now (in which case it is blacklisted).
 */
export function boundedRegexGroups(
  pattern: string,
  flags: string,
  value: string,
  budgetMs: number = REGEX_TIME_BUDGET_MS
): Record<string, string | undefined> | null {
  const key = poisonKey(pattern, flags);
  if (isBlocked(key, value)) return null;
  if (!worker || !ctl || !groupsPort) {
    if (!startWorker() || !worker || !ctl || !groupsPort) return null;
  }
  const w = worker;
  const view = ctl;
  const port = groupsPort;
  Atomics.store(view, 0, 0);
  w.postMessage({ pattern, flags, value, groups: true });
  if (Atomics.wait(view, 0, 0, budgetMs) === 'timed-out') {
    poison(key, value);
    killWorker();
    return null;
  }
  const received = receiveMessageOnPort(port);
  if (Atomics.load(view, 1) !== 1 || !received) return null;
  return (received.message as Record<string, string | undefined> | null) ?? null;
}

/**
 * True when `/pattern/flags` is a valid regular expression. The pattern is
 * compiled in the guard worker, never on the calling thread.
 */
export function boundedRegexCompiles(pattern: string, flags: string): boolean {
  if (!worker || !ctl) {
    if (!startWorker() || !worker || !ctl) return false;
  }
  const w = worker;
  const view = ctl;
  Atomics.store(view, 0, 0);
  w.postMessage({ pattern, flags, value: '', compileOnly: true });
  if (Atomics.wait(view, 0, 0, WORKER_START_BUDGET_MS) === 'timed-out') {
    killWorker();
    return false;
  }
  return Atomics.load(view, 1) === 1;
}

/** Test hook: drop the worker and the blacklist. */
export function resetRegexGuard(): void {
  killWorker();
  clearPoisoned();
}
