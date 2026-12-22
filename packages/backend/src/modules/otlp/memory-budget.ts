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

export function exportCost(bytes: number, shape: Shape = { records: 0, messages: 0 }): number {
  return bytes * PER_BYTE + shape.records * PER_RECORD + shape.messages * PER_MESSAGE;
}

export class IngestMemory {
  private readonly turns: Turns;

  constructor(readonly budget: number) {
    this.turns = new Turns(budget);
  }

  /** It would not fit even with nothing else in hand. */
  tooLarge(cost: number): boolean {
    return cost > this.budget;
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

/** Follows the heap limit, which Node takes from the memory of the container. */
export const ingestMemory = new IngestMemory(
  Math.max(MIN_BUDGET_BYTES, v8.getHeapStatistics().heap_size_limit - BASELINE_BYTES)
);
