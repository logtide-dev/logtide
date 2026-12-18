// ============================================================================
// Stored quanta of the span totals, and percentiles from them
// ============================================================================
// A totals document keeps its spans per duration quantum as bytes: for each
// quantum, in ascending order, the distance from the one before and the number
// of spans, as varints. As an array of subdocuments the same data is about ten
// times larger, and the server adds up arrays only by unwinding them: for
// 400M spans a month that took 78 s over 30 days. Here they are added up as
// they arrive.

import { durationQuantum, quantilesOfQuanta, quantumWidth } from '../../core/duration-quantum.js';

/** Quanta below this are one millisecond wide; each power of two above has HALF of them. */
const EXACT = 64;
const HALF = EXACT / 2;

/** Position of a quantum among all quanta, so that neighbours are one apart. */
export function quantumIndex(quantum: number): number {
  if (!(quantum >= EXACT)) return Number.isFinite(quantum) ? Math.max(0, Math.trunc(quantum)) : 0;
  const width = quantumWidth(quantum);
  return EXACT + (Math.log2(width) - 1) * HALF + (quantum / width - HALF);
}

/** The quantum at a position. */
export function quantumAt(index: number): number {
  if (index < EXACT) return index;
  const power = Math.floor((index - EXACT) / HALF) + 1;
  return (HALF + ((index - EXACT) % HALF)) * 2 ** power;
}

/** The stored form of the spans per quantum index. */
export function encodeQuanta(counts: Map<number, number>): Buffer {
  const bytes: number[] = [];
  const varint = (value: number): void => {
    let rest = value;
    while (rest >= 128) {
      bytes.push((rest % 128) | 128);
      rest = Math.floor(rest / 128);
    }
    bytes.push(rest);
  };
  let last = 0;
  for (const [index, n] of [...counts].sort((a, b) => a[0] - b[0])) {
    varint(index - last);
    varint(n);
    last = index;
  }
  return Buffer.from(bytes);
}

/** Thrown when the groups of a read need more memory than QuantaSums allows. */
export class TooManyQuantaError extends Error {}

/**
 * Memory of one QuantaSums, as counters of 4 bytes (48 MB). A read is let in
 * when its groups times COUNTERS_PER_GROUP fit (fitsQuanta), before any work:
 * 62,500 groups, such as 50 groups of hourly points over a month. The limit
 * also stops a read whose groups turn out wider.
 */
export const QUANTA_LIMITS = {
  counters: 12_000_000,
  /** Counters a group is expected to need: its quanta up to about 8 s. */
  perGroup: 192,
};

/** Whether the quanta of `groups` groups are expected to fit in one QuantaSums. */
export const fitsQuanta = (groups: number): boolean => groups * QUANTA_LIMITS.perGroup <= QUANTA_LIMITS.counters;
/** Groups handled between two yields to the event loop. */
const GROUPS_PER_TURN = 2_000;

/** Stored spans per group and quantum, added up from encoded quanta and single counts. */
export class QuantaSums {
  private readonly groups = new Map<string, { id: unknown; counts: Uint32Array }>();
  private counters = 0;

  private group(id: unknown): { id: unknown; counts: Uint32Array } {
    const key = JSON.stringify(id);
    let group = this.groups.get(key);
    if (!group) {
      group = { id, counts: new Uint32Array(0) };
      this.groups.set(key, group);
      // A map entry and its key cost about as much as these.
      this.reserve(64);
    }
    return group;
  }

  private reserve(counters: number): void {
    this.counters += counters;
    if (this.counters > QUANTA_LIMITS.counters) throw new TooManyQuantaError('The groups of this read need too much memory');
  }

  private grow(group: { counts: Uint32Array }, index: number): Uint32Array {
    if (index < group.counts.length) return group.counts;
    const grown = new Uint32Array((Math.floor(index / HALF) + 1) * HALF);
    this.reserve(grown.length - group.counts.length);
    grown.set(group.counts);
    return (group.counts = grown);
  }

  private static add(counts: Uint32Array, index: number, n: number): void {
    const sum = counts[index] + n;
    if (sum > 0xffff_ffff) throw new TooManyQuantaError('More spans in one quantum than a counter holds');
    counts[index] = sum;
  }

  addEncoded(id: unknown, bytes: Uint8Array): void {
    const group = this.group(id);
    let counts = group.counts;
    let index = 0;
    let at = 0;
    const varint = (): number => {
      let value = 0;
      for (let scale = 1; ; scale *= 128) {
        const byte = bytes[at++];
        if (byte === undefined) throw new Error('Truncated quanta in the span totals');
        value += (byte & 127) * scale;
        if (byte < 128) return value;
      }
    };
    while (at < bytes.length) {
      index += varint();
      const n = varint();
      if (index >= counts.length) counts = this.grow(group, index);
      QuantaSums.add(counts, index, n);
    }
  }

  /** `n` spans of `durationMs` (the server groups them by whole millisecond). */
  addSpans(id: unknown, durationMs: number, n: number): void {
    const group = this.group(id);
    const index = quantumIndex(durationQuantum(durationMs));
    QuantaSums.add(this.grow(group, index), index, n);
  }

  /** Per group its stored spans and percentiles (quantilesOfQuanta), letting other work run every GROUPS_PER_TURN groups. */
  async percentiles(ps: readonly number[]): Promise<{ _id: unknown; stored: number; p: number[] }[]> {
    const rows: { _id: unknown; stored: number; p: number[] }[] = [];
    let turn = 0;
    for (const { id, counts } of this.groups.values()) {
      if (++turn % GROUPS_PER_TURN === 0) await new Promise((resolve) => setImmediate(resolve));
      const quanta: [number, number][] = [];
      let stored = 0;
      counts.forEach((n, index) => {
        if (n === 0) return;
        quanta.push([quantumAt(index), n]);
        stored += n;
      });
      const p = quantilesOfQuanta(quanta, ps);
      if (p) rows.push({ _id: id, stored, p });
    }
    return rows;
  }
}
