/**
 * How much the requests in hand may take of the heap, over gRPC and HTTP
 * together. Past the limit of V8 the process dies for every tenant, so a
 * request waits for room, is asked to come again, or is refused for good when
 * this server could never hold it.
 */
import v8 from 'node:v8';
import type { JsonShape } from '../../utils/json-bounds.js';
import type { Shape } from './grpc/shape.js';
import { KeyedTurns, Turns } from './grpc/turns.js';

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
const PER_MESSAGE = 160;
/*
 * The same for what a JSON body holds, by the smallest heap that a body of one
 * kind of value survives: 80 bytes for each empty object, 20 for a number,
 * 85 for a short text, 125 for a field with a name of its own, and 10 for each
 * byte of a text outside Latin-1.
 */
const PER_OPENING = 96;
const PER_FIELD = 128;
const PER_TEXT = 64;
const PER_SEPARATOR = 24;
const PER_WIDE_BYTE = 6;
/** What the values of an ordinary record come to: they are not counted twice. */
const PER_JSON_RECORD = 2048;
/** Told to the sender of an export refused for good, over gRPC and HTTP. */
export const TOO_LARGE_MESSAGE = 'Too much in one export for the memory of this server: send smaller batches';
/** Bodies this small are not worth making anyone wait for. */
export const SMALL_BYTES = 256 * 1024;
const MIN_BYTES_BUDGET = 32 * 1024 * 1024;
const SMALL_SHARE = 8;
const STRANGERS_SHARE = 4;
/** What one sender may hold of the room for bytes: with large bodies, and apart from them with small ones. */
const SENDER_SHARE = 2;
const SENDER_SMALL_SHARE = 4;

export function exportCost(bytes: number, shape: Shape = { records: 0, messages: 0 }): number {
  return bytes * PER_BYTE + shape.records * PER_RECORD + shape.messages * PER_MESSAGE;
}

/** What a JSON body of so many bytes costs, from its text to the stored records. */
export function jsonCost(bytes: number, { openings, fields, strings, separators, wide, records }: JsonShape): number {
  const values =
    openings * PER_OPENING + fields * PER_FIELD + Math.max(0, strings - fields) * PER_TEXT + separators * PER_SEPARATOR;
  return bytes * PER_BYTE + wide * PER_WIDE_BYTE + Math.max(values, records * PER_JSON_RECORD);
}

/** What parsed values take as they are, at most 100 levels deep. */
export function valuesCost(value: unknown): number {
  if (typeof value === 'string') return PER_TEXT + value.length;
  if (value === null || typeof value !== 'object') return PER_SEPARATOR;
  let cost = PER_OPENING;
  if (Array.isArray(value)) for (const item of value) cost += valuesCost(item);
  else for (const key in value) cost += PER_FIELD + valuesCost((value as Record<string, unknown>)[key]);
  return cost;
}

/** A cost this small does not wait behind the large ones. */
export const SMALL_COST = 1024 * 1024;

/** Room for bytes, of which one sender gets a part only. */
class Lane {
  readonly turns: Turns;
  readonly share: number;
  readonly largeOf: KeyedTurns;
  readonly smallOf: KeyedTurns;

  constructor(budget: number) {
    this.turns = new Turns(budget);
    this.share = budget / SENDER_SHARE;
    this.largeOf = new KeyedTurns(this.share);
    this.smallOf = new KeyedTurns(budget / SENDER_SMALL_SHARE);
  }
}

export class IngestMemory {
  private readonly turns: Turns;
  /** Kept for the small ones, on top of the budget. */
  private readonly small: Turns;
  /** The bytes as they are on the wire or inflated: buffers, outside the heap. */
  private readonly buffers: Lane;
  /** The same for senders not known yet, who cannot take the room of the others. */
  private readonly strangers: Lane;

  constructor(
    /** What the exports processed at once may cost together. */
    readonly budget: number,
    readonly bytesBudget = Math.max(MIN_BYTES_BUDGET, budget / 4),
    /** What one may cost alone: above the budget it is processed by itself. */
    private readonly ceiling = budget
  ) {
    this.turns = new Turns(budget);
    this.small = new Turns(budget / SMALL_SHARE);
    this.buffers = new Lane(bytesBudget);
    this.strangers = new Lane(bytesBudget / STRANGERS_SHARE);
  }

  /**
   * Room for a body about to be read: its sender waits until there is some. One
   * over the budget is read alone. A named sender waits for its own bodies past
   * its share, and one body over the share counts as the share: it keeps out the
   * others of that sender, not those of everyone.
   */
  async takeBytes(bytes: number, waitMs: number, known = true, sender?: string): Promise<(() => void) | null> {
    const { turns, share, largeOf, smallOf } = known ? this.buffers : this.strangers;
    const small = bytes <= SMALL_BYTES;
    if (sender === undefined) return small ? turns.hold(bytes) : turns.take(bytes, waitMs);

    const cost = Math.min(bytes, share);
    const until = Date.now() + waitMs;
    const leave = await (small ? smallOf : largeOf).take(sender, waitMs, cost);
    if (!leave) return null;
    const free = small ? turns.hold(cost) : await turns.take(cost, Math.max(0, until - Date.now()));
    if (!free) {
      leave();
      return null;
    }
    return () => {
      free();
      leave();
    };
  }

  /** Room for bytes that are here already, or null: they are then let go of. */
  tryBytes(bytes: number, known = true): (() => void) | null {
    const { turns } = known ? this.buffers : this.strangers;
    if (bytes > SMALL_BYTES && !turns.fits(bytes)) return null;
    return turns.hold(bytes);
  }

  /** It would not fit even with nothing else in hand. */
  tooLarge(cost: number): boolean {
    return cost > this.ceiling;
  }

  /** Resolves with what gives the room back, or null if there was none within `waitMs`. */
  async take(cost: number, waitMs: number): Promise<(() => void) | null> {
    if (cost <= SMALL_COST && this.small.fits(cost)) return this.small.hold(cost);
    return this.turns.take(cost, waitMs);
  }

  /** Counts what is in memory anyway, such as the work left after an answer. */
  hold(cost: number): () => void {
    return this.turns.hold(cost);
  }
}

/*
 * The costs are estimates, and a heap that runs out takes the process down: the
 * requests in hand together get 60% of the room, one alone may use all of it but
 * the part of the small ones.
 */
const room = v8.getHeapStatistics().heap_size_limit - BASELINE_BYTES;
const together = (room * 0.6 * SMALL_SHARE) / (SMALL_SHARE + 1);

/** Follows the heap limit, which Node takes from the memory of the container. */
export const ingestMemory = new IngestMemory(
  Math.max(MIN_BUDGET_BYTES, together),
  undefined,
  Math.max(MIN_BUDGET_BYTES, room - together / SMALL_SHARE)
);
