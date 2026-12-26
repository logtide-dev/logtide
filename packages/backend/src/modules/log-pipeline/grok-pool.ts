/**
 * Runs batches of values against a user-supplied pattern on worker threads.
 *
 * The caller awaits a promise and the event loop is never blocked (contrast
 * with regex-guard.ts in @logtide/sigma-engine, whose callers wait synchronously). A pattern that
 * backtracks cannot be interrupted from inside its thread, so the main thread
 * watches the clock: the worker writes the start time of the value it is on to
 * shared memory and posts each result as soon as it has it. When a value or
 * the batch runs out of time the results already posted are kept, the thread
 * is terminated and another one takes its place.
 *
 * Only a slow value suspends its pattern, and only for the organization and
 * the scope (live, preview...) it came from. Neither waiting for a thread nor a long batch ever does.
 */

import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import { QUEUE_WAIT_MS, SUSPEND_MS, VALUE_BUDGET_MS, poolSize } from './limits.js';

export type GrokOutcome = 'ok' | 'timeout' | 'overload' | 'invalid' | 'suspended';

type Groups = Record<string, string | undefined> | null | undefined;

export interface GrokBatchResult {
  outcome: GrokOutcome;
  /** Same length as `values`; undefined = not processed, null = no match. */
  groups: Groups[];
  /** Time spent executing, the wait for a thread excluded. At least `budgetMs` when the batch ran out of it. */
  elapsedMs: number;
  /** Time spent waiting for a thread. */
  waitedMs: number;
  /** With `positions`: where each named group was found, [start, end) in the value. */
  ranges?: Array<GroupRanges | undefined>;
  /** With `find`: the matches in each value, undefined where it was not searched to the end. `groups` stays empty. */
  found?: Array<Found | undefined>;
  /** The value that ran out of its time, when that is what ended the batch. */
  slowIndex?: number;
}

/** All the matches in a value: `places` as start and length in turn, `texts` as the first group or, without, the match. */
export type Found = number[] | string[];

export type GroupRanges = Record<string, [number, number] | undefined>;

export interface GrokBatchRequest {
  organizationId: string;
  source: string;
  values: string[];
  /** Limit on the execution, counted from its start. */
  budgetMs: number;
  /** Shorter wait than the one of the pool, for a batch that has already waited. */
  waitMs?: number;
  /** A pattern is suspended only for the scope it was slow in. Default 'live'. */
  scope?: string;
  /** Also returns `ranges`. Slower: V8 matches twice. */
  positions?: boolean;
  /** Looks for every match in each value instead of the named groups of the first. */
  find?: 'places' | 'texts';
  /** With `find`: the matches after this many are not looked for. */
  maxMatches?: number;
  /** With `find`: the flags of the pattern. */
  flags?: string;
  /** Limit on one value, instead of the one of the pool. */
  valueBudgetMs?: number;
}

export interface GrokPoolOptions {
  size: number;
  valueBudgetMs: number;
  queueWaitMs: number;
  suspendMs: number;
  /** Characters of the batches that may wait for a thread; past it a batch settles as `overload`. Default no limit. */
  maxWaitingChars: number;
}

interface Job {
  req: GrokBatchRequest;
  /** Characters of its values. */
  size: number;
  groups: Groups[];
  ranges?: Array<GroupRanges | undefined>;
  found?: Array<Found | undefined>;
  queuedAt: number;
  waitedMs: number;
  waitTimer?: NodeJS.Timeout;
  resolve: (result: GrokBatchResult) => void;
}

interface Slot {
  worker: Worker;
  port: MessagePort;
  /** Start of the current value in process.hrtime nanoseconds, 0 when idle. */
  clock: BigInt64Array;
  /** Index of the current value. */
  position: Int32Array;
  ready: boolean;
  job: Job | null;
  startedAt: number;
  timer?: NodeJS.Timeout;
}

type WorkerMessage =
  | { type: 'ready' }
  | { type: 'value'; index: number; groups: Groups; ranges?: GroupRanges }
  | { type: 'found'; from: number; found: Found[] }
  | { type: 'done'; invalid: boolean; elapsedMs: number };

const MAX_SUSPENDED = 1_000;

// process.hrtime is one clock for every thread of the process.
const WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const { port, shared } = workerData;
const clock = new BigInt64Array(shared, 0, 1);
const position = new Int32Array(shared, 8, 1);
const cache = new Map();
const now = () => process.hrtime.bigint();
// Posted together: a batch can hold thousands of short values.
const POST_EVERY_NS = 5000000n;
const findAll = (re, value, find, maxMatches) => {
  const out = [];
  re.lastIndex = 0;
  for (let n = 0, match; n < maxMatches && (match = re.exec(value)) !== null; n++) {
    if (find === 'texts') out.push(match[1] || match[0]);
    else out.push(match.index, match[0].length);
    if (match.index === re.lastIndex) re.lastIndex++;
  }
  return out;
};
port.on('message', ({ source, values, positions, find, flags: ownFlags, maxMatches }) => {
  const began = now();
  Atomics.store(clock, 0, began);
  let invalid = false;
  const flags = find ? ownFlags : positions ? 'd' : '';
  const key = flags + '/' + source;
  let re = cache.get(key);
  if (re === undefined) {
    try {
      re = new RegExp(source, flags);
      if (cache.size >= 500) cache.clear();
      cache.set(key, re);
    } catch {
      invalid = true;
    }
  }
  if (!invalid && find) {
    let from = 0;
    let found = [];
    let postedAt = began;
    for (let index = 0; index < values.length; index++) {
      const at = now();
      if (at - postedAt > POST_EVERY_NS && found.length > 0) {
        port.postMessage({ type: 'found', from, found });
        from = index;
        found = [];
        postedAt = at;
      }
      Atomics.store(position, 0, index);
      Atomics.store(clock, 0, at);
      found.push(findAll(re, values[index], find, maxMatches));
    }
    if (found.length > 0) port.postMessage({ type: 'found', from, found });
  } else if (!invalid) {
    for (let index = 0; index < values.length; index++) {
      Atomics.store(clock, 0, now());
      let groups;
      let ranges;
      try {
        const match = re.exec(values[index]);
        groups = match ? { ...match.groups } : null;
        if (match && positions) ranges = { ...match.indices.groups };
      } catch {
        groups = undefined;
      }
      port.postMessage({ type: 'value', index, groups, ranges });
    }
  }
  Atomics.store(clock, 0, 0n);
  port.postMessage({ type: 'done', invalid, elapsedMs: Number(now() - began) / 1e6 });
});
port.postMessage({ type: 'ready' });
`;

export class GrokPool {
  private readonly options: GrokPoolOptions;
  private slots: Slot[] = [];
  /** Waiting batches of each organization, first in first out. */
  private queues = new Map<string, Job[]>();
  /** When each organization with work in the pool last got a thread. */
  private lastTurn = new Map<string, number>();
  private turn = 0;
  /** Suspended patterns and the time they can be tried again. */
  private suspended = new Map<string, number>();
  private closed = false;
  private waitingChars = 0;

  constructor(opts: Partial<GrokPoolOptions> = {}) {
    this.options = {
      size: Math.max(1, opts.size ?? poolSize()),
      valueBudgetMs: opts.valueBudgetMs ?? VALUE_BUDGET_MS,
      queueWaitMs: opts.queueWaitMs ?? QUEUE_WAIT_MS,
      suspendMs: opts.suspendMs ?? SUSPEND_MS,
      maxWaitingChars: opts.maxWaitingChars ?? Infinity,
    };
  }

  /** Never rejects because of the pattern or the load: see `outcome`. */
  run(req: GrokBatchRequest): Promise<GrokBatchResult> {
    return new Promise((resolve) => {
      const job: Job = {
        req,
        size: req.values.reduce((sum, value) => sum + value.length, 0),
        groups: new Array<Groups>(req.values.length).fill(undefined),
        ranges: req.positions ? new Array<undefined>(req.values.length).fill(undefined) : undefined,
        found: req.find ? new Array<undefined>(req.values.length).fill(undefined) : undefined,
        queuedAt: performance.now(),
        waitedMs: 0,
        resolve,
      };
      if (this.closed) return this.settle(job, 'overload', 0);
      if (this.isSuspended(req)) return this.settle(job, 'suspended', 0);
      if (this.waitingChars + job.size > this.options.maxWaitingChars) return this.settle(job, 'overload', 0);

      // Back from idle: ahead of who was served last, behind who still waits.
      if (!this.lastTurn.has(req.organizationId)) this.lastTurn.set(req.organizationId, this.turn - 0.5);
      const queue = this.queues.get(req.organizationId);
      if (queue) queue.push(job);
      else this.queues.set(req.organizationId, [job]);
      this.waitingChars += job.size;

      const waitMs = Math.max(0, Math.min(req.waitMs ?? Infinity, this.options.queueWaitMs));
      job.waitTimer = setTimeout(() => this.giveUp(job), waitMs);
      job.waitTimer.unref();
      this.dispatch();
    });
  }

  /** Terminates the threads. Batches running or waiting settle as `overload`. */
  async close(): Promise<void> {
    this.closed = true;
    const slots = this.slots;
    this.slots = [];
    const stopped = slots.map((slot) => {
      this.drain(slot);
      const job = slot.job;
      slot.job = null;
      if (job) this.settle(job, 'overload', performance.now() - slot.startedAt);
      return this.stop(slot);
    });
    this.failWaiting();
    await Promise.all(stopped);
  }

  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  private dispatch(): void {
    for (;;) {
      const slot = this.slots.find((s) => s.ready && !s.job);
      if (!slot) break;
      const job = this.nextJob();
      if (!job) break;
      this.start(slot, job);
    }

    let waiting = 0;
    for (const queue of this.queues.values()) waiting += queue.length;
    const running = this.slots.filter((s) => s.job).length;
    const wanted = Math.min(this.options.size, running + waiting);
    while (!this.closed && this.slots.length < wanted) {
      if (!this.spawn()) {
        if (this.slots.length === 0) this.failWaiting();
        break;
      }
    }
  }

  /**
   * The next batch to run: the organization served least recently goes first,
   * and while others wait none gets more than half of the threads.
   */
  private nextJob(): Job | null {
    for (;;) {
      const half = Math.max(1, Math.floor(this.options.size / 2));
      let next: string | null = null;
      for (const organizationId of this.queues.keys()) {
        if (this.queues.size > 1 && this.runningFor(organizationId) >= half) continue;
        if (next === null || this.turnOf(organizationId) < this.turnOf(next)) next = organizationId;
      }
      if (next === null) return null;

      const job = this.queues.get(next)![0];
      this.unqueue(job);
      // Suspended by a batch that ran while this one was waiting.
      if (this.isSuspended(job.req)) {
        this.settle(job, 'suspended', 0);
        continue;
      }
      this.lastTurn.set(next, ++this.turn);
      return job;
    }
  }

  private turnOf(organizationId: string): number {
    return this.lastTurn.get(organizationId) ?? 0;
  }

  private runningFor(organizationId: string): number {
    return this.slots.filter((s) => s.job?.req.organizationId === organizationId).length;
  }

  private unqueue(job: Job): void {
    clearTimeout(job.waitTimer);
    job.waitedMs = performance.now() - job.queuedAt;
    const { organizationId } = job.req;
    const queue = this.queues.get(organizationId);
    const index = queue?.indexOf(job) ?? -1;
    if (!queue || index < 0) return;
    queue.splice(index, 1);
    this.waitingChars -= job.size;
    if (queue.length === 0) this.queues.delete(organizationId);
  }

  private giveUp(job: Job): void {
    this.unqueue(job);
    this.settle(job, 'overload', 0);
    // Its organization may have been the reason another one was held at half.
    this.dispatch();
  }

  private failWaiting(): void {
    for (const queue of [...this.queues.values()]) {
      for (const job of [...queue]) {
        this.unqueue(job);
        this.settle(job, 'overload', 0);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  private start(slot: Slot, job: Job): void {
    slot.job = job;
    slot.startedAt = performance.now();
    slot.port.postMessage({
      source: job.req.source,
      values: job.req.values,
      positions: job.req.positions === true,
      find: job.req.find,
      // Every match needs the global flag; the threads do not know a sticky search.
      flags: `${(job.req.flags ?? '').replace(/[gy]/g, '')}g`,
      maxMatches: job.req.maxMatches ?? Infinity,
    });
    this.watch(slot);
  }

  /** Sets a timer for the first moment at which the batch can be out of time. */
  private watch(slot: Slot): void {
    const job = slot.job!;
    const batchLeft = job.req.budgetMs - (performance.now() - slot.startedAt);
    const valueLeft = this.valueBudgetOf(job) - this.valueElapsedMs(slot);
    slot.timer = setTimeout(() => this.check(slot, job), Math.max(1, Math.ceil(Math.min(batchLeft, valueLeft))));
    slot.timer.unref();
  }

  private check(slot: Slot, job: Job): void {
    // Results can be waiting behind this timer when the event loop was busy.
    this.drain(slot);
    if (slot.job !== job) return this.dispatch();

    const elapsedMs = performance.now() - slot.startedAt;
    const slowValue = this.valueElapsedMs(slot) >= this.valueBudgetOf(job);
    if (!slowValue && elapsedMs < job.req.budgetMs) return this.watch(slot);

    if (slowValue) this.suspend(job.req);
    this.remove(slot);
    void this.stop(slot);
    this.settle(job, 'timeout', elapsedMs, slowValue && job.req.find ? Atomics.load(slot.position, 0) : undefined);
    if (!this.closed) this.spawn();
    this.dispatch();
  }

  private valueBudgetOf(job: Job): number {
    return job.req.valueBudgetMs ?? this.options.valueBudgetMs;
  }

  /** How long the thread has been on its current value, 0 when it is on none. */
  private valueElapsedMs(slot: Slot): number {
    const startedAt = Atomics.load(slot.clock, 0);
    return startedAt === 0n ? 0 : Number(process.hrtime.bigint() - startedAt) / 1e6;
  }

  private drain(slot: Slot): void {
    let received: { message: WorkerMessage } | undefined;
    while ((received = receiveMessageOnPort(slot.port) as { message: WorkerMessage } | undefined)) {
      this.receive(slot, received.message);
    }
  }

  private receive(slot: Slot, message: WorkerMessage): void {
    if (message.type === 'ready') {
      slot.ready = true;
      return;
    }
    const job = slot.job;
    if (!job) return;
    if (message.type === 'value') {
      job.groups[message.index] = message.groups;
      if (job.ranges) job.ranges[message.index] = message.ranges;
      return;
    }
    if (message.type === 'found') {
      message.found.forEach((found, i) => (job.found![message.from + i] = found));
      return;
    }
    clearTimeout(slot.timer);
    slot.job = null;
    this.settle(job, message.invalid ? 'invalid' : 'ok', message.elapsedMs);
  }

  private settle(job: Job, outcome: GrokOutcome, elapsedMs: number, slowIndex?: number): void {
    clearTimeout(job.waitTimer);
    const { organizationId } = job.req;
    if (!this.queues.has(organizationId) && this.runningFor(organizationId) === 0) {
      this.lastTurn.delete(organizationId);
    }
    job.resolve({ outcome, groups: job.groups, elapsedMs, waitedMs: job.waitedMs, ranges: job.ranges, found: job.found, slowIndex });
  }

  // -------------------------------------------------------------------------
  // Threads
  // -------------------------------------------------------------------------

  private spawn(): boolean {
    const shared = new SharedArrayBuffer(16);
    const { port1, port2 } = new MessageChannel();
    let worker: Worker;
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        execArgv: [],
        workerData: { shared, port: port2 },
        transferList: [port2],
      });
    } catch (err) {
      console.error('[Pipeline] Failed to start a grok thread:', err);
      port1.close();
      return false;
    }
    const slot: Slot = {
      worker,
      port: port1,
      clock: new BigInt64Array(shared, 0, 1),
      position: new Int32Array(shared, 8, 1),
      ready: false,
      job: null,
      startedAt: 0,
    };
    this.slots.push(slot);
    port1.on('message', (message: WorkerMessage) => {
      this.receive(slot, message);
      if (message.type === 'ready' || message.type === 'done') this.dispatch();
    });
    worker.on('error', (err) => console.error('[Pipeline] Grok thread failed:', err));
    worker.on('exit', () => this.onExit(slot));
    // After the listeners: adding one to a port refs it again.
    port1.unref();
    worker.unref();
    return true;
  }

  /** A thread that died on its own; the ones we stop are already out of `slots`. */
  private onExit(slot: Slot): void {
    if (!this.slots.includes(slot)) return;
    this.drain(slot);
    this.remove(slot);
    slot.port.close();
    const job = slot.job;
    slot.job = null;
    if (job) this.settle(job, 'overload', performance.now() - slot.startedAt);
    // It never came up: do not start threads in a loop for the same batches.
    if (!slot.ready && this.slots.length === 0) this.failWaiting();
    this.dispatch();
  }

  private remove(slot: Slot): void {
    clearTimeout(slot.timer);
    this.slots = this.slots.filter((s) => s !== slot);
  }

  private async stop(slot: Slot): Promise<void> {
    clearTimeout(slot.timer);
    slot.port.close();
    await slot.worker.terminate();
  }

  // -------------------------------------------------------------------------
  // Suspended patterns
  // -------------------------------------------------------------------------

  private isSuspended(req: GrokBatchRequest): boolean {
    const key = suspensionKey(req);
    const until = this.suspended.get(key);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.suspended.delete(key);
    return false;
  }

  private suspend(req: GrokBatchRequest): void {
    const key = suspensionKey(req);
    this.suspended.delete(key);
    if (this.suspended.size >= MAX_SUSPENDED) {
      const oldest = this.suspended.keys().next().value;
      if (oldest !== undefined) this.suspended.delete(oldest);
    }
    this.suspended.set(key, Date.now() + this.options.suspendMs);
  }
}

function suspensionKey(req: GrokBatchRequest): string {
  return JSON.stringify([req.organizationId, req.scope ?? 'live', req.source]);
}

/** The threads that parse pipelines during ingestion. Nothing else may use them: a reader would hold ingestion up. */
export const grokPool = new GrokPool();
