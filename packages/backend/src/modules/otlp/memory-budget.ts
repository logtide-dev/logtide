/**
 * How much the exports in hand may take of the heap, over gRPC and HTTP
 * together. Past the limit of V8 the process dies for every tenant, so an
 * export waits for room, is asked to come again, or is refused for good when
 * this server could never hold it.
 */
import v8 from 'node:v8';
import type { Shape } from './grpc/shape.js';
import { Turns } from './grpc/turns.js';

/** What the server holds with nothing to do, and a margin. */
const BASELINE_BYTES = 128 * 1024 * 1024;
const MIN_BUDGET_BYTES = 32 * 1024 * 1024;
/*
 * Decoded objects, the copies of the pipeline, the insert parameters, the rows
 * read back and the queue jobs: measured by what a container of a given size
 * survives, rounded up.
 */
const PER_BYTE = 4;
const PER_RECORD = 1536;
const PER_MESSAGE = 128;
/** Told to the sender of an export refused for good, over gRPC and HTTP. */
export const TOO_LARGE_MESSAGE = 'Too much in one export for the memory of this server: send smaller batches';
/** Bodies this small are not worth making anyone wait for. */
export const SMALL_BYTES = 256 * 1024;
const MIN_BYTES_BUDGET = 32 * 1024 * 1024;

export function exportCost(bytes: number, shape: Shape = { records: 0, messages: 0 }): number {
  return bytes * PER_BYTE + shape.records * PER_RECORD + shape.messages * PER_MESSAGE;
}

export class IngestMemory {
  private readonly turns: Turns;
  /** The bytes as they are on the wire or inflated: buffers, outside the heap. */
  private readonly buffers: Turns;

  constructor(
    /** What the exports processed at once may cost together. */
    readonly budget: number,
    readonly bytesBudget = Math.max(MIN_BYTES_BUDGET, budget / 4),
    /** What one may cost alone: above the budget it is processed by itself. */
    private readonly ceiling = budget
  ) {
    this.turns = new Turns(budget);
    this.buffers = new Turns(bytesBudget);
  }

  /** Room for a body about to be read: its sender waits until there is some. */
  async takeBytes(bytes: number, waitMs: number): Promise<(() => void) | null> {
    if (bytes <= SMALL_BYTES) return this.buffers.hold(bytes);
    return this.buffers.take(bytes, waitMs);
  }

  /** Room for bytes that are here already, or null: they are then let go of. */
  tryBytes(bytes: number): (() => void) | null {
    if (bytes > SMALL_BYTES && !this.buffers.fits(bytes)) return null;
    return this.buffers.hold(bytes);
  }

  /** It would not fit even with nothing else in hand. */
  tooLarge(cost: number): boolean {
    return cost > this.ceiling;
  }

  /** Resolves with what gives the room back, or null if there was none within `waitMs`. */
  take(cost: number, waitMs: number): Promise<(() => void) | null> {
    return this.turns.take(cost, waitMs);
  }

  /** Counts what is in memory anyway, such as the work left after an answer. */
  hold(cost: number): () => void {
    return this.turns.hold(cost);
  }
}

/*
 * The costs are estimates, and a heap that runs out takes the process down: the
 * exports in hand together get 60% of the room, one alone may use all of it.
 */
const room = v8.getHeapStatistics().heap_size_limit - BASELINE_BYTES;

/** Follows the heap limit, which Node takes from the memory of the container. */
export const ingestMemory = new IngestMemory(
  Math.max(MIN_BUDGET_BYTES, room * 0.6),
  undefined,
  Math.max(MIN_BUDGET_BYTES, room)
);
