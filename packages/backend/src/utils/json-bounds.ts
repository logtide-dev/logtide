/**
 * What parsing JSON costs follows the number of values far more than the
 * bytes: a body of tiny ones takes twenty times its size and seconds in one
 * stretch. They are counted in the bytes first, so that memory can be set aside
 * for them (modules/otlp/bound.ts).
 */
import { takingTurns } from './turns.js';

/** Objects and arrays one body may hold. 100,000 rich logs have well under 1,000,000. */
export const MAX_OPENINGS = 2_000_000;

export class TooManyValuesError extends Error {
  readonly statusCode = 413;
  constructor() {
    super(
      `The body holds more than ${MAX_OPENINGS} objects and arrays. Send it in smaller batches: ` +
        'in Vector set batch.max_events, in Fluent Bit lower the chunk size or flush more often.'
    );
    this.name = 'TooManyValuesError';
  }
}

export interface JsonShape {
  /** Objects and arrays. */
  openings: number;
  /** Fields of objects. */
  fields: number;
  /** Strings, the names of the fields included. */
  strings: number;
  /** Bytes of the strings that take two bytes a character once read. */
  wide: number;
  /** Fields and items of arrays, all but the first of each. */
  separators: number;
  /** Logs, spans or data points: lines, items of a top array and of the arrays that hold them. */
  records: number;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
/** Lead byte of the first character outside Latin-1. */
const FIRST_WIDE = 0xc4;
/** Bytes looked at between two looks at the clock. */
const SLICE = 256 * 1024;
/** Records are never deeper than this. */
const MAX_RECORD_DEPTH = 16;
const RECORD_ARRAY = /^(logs|logRecords|log_records|spans|dataPoints|data_points)$/;

/**
 * Counts the values of a JSON or NDJSON text, giving way to other work.
 * Throws TooManyValuesError. Bytes that are not JSON are no error here.
 */
export async function measureJson(bytes: Buffer): Promise<JsonShape> {
  const shape: JsonShape = { openings: 0, fields: 0, strings: 0, wide: 0, separators: 0, records: 0 };
  /** Whether the array at each depth holds records. */
  const holdsRecords = new Uint8Array(MAX_RECORD_DEPTH);
  let depth = 0;
  let inString = false;
  let escaped = false;
  let wide = false;
  /** The last string, and whether a colon is all that came after it. */
  let from = 0;
  let to = 0;
  let named = false;

  const isRecordArray = (): boolean => {
    if (depth === 0) return true;
    if (!named) return false;
    // A name written with escapes is not worth decoding: it counts as one of them.
    const name = bytes.toString('latin1', from, Math.min(to, from + 80));
    return name.includes('\\') || RECORD_ARRAY.test(name);
  };

  const turn = takingTurns();
  for (let at = 0; at < bytes.length; ) {
    const end = Math.min(at + SLICE, bytes.length);
    for (; at < end; at++) {
      const byte = bytes[at];
      if (inString) {
        if (escaped) escaped = false;
        else if (byte === BACKSLASH) escaped = true;
        else if (byte === QUOTE) {
          inString = false;
          to = at;
          if (wide) shape.wide += to - from;
        } else if (byte >= FIRST_WIDE) wide = true;
        continue;
      }
      switch (byte) {
        case QUOTE:
          inString = true;
          wide = false;
          shape.strings++;
          named = false;
          from = at + 1;
          break;
        case 0x3a: // :
          shape.fields++;
          named = true;
          break;
        case 0x2c: // ,
          shape.separators++;
          named = false;
          if (depth < MAX_RECORD_DEPTH && holdsRecords[depth]) shape.records++;
          break;
        case 0x7b: // {
        case 0x5b: // [
          if (++shape.openings > MAX_OPENINGS) throw new TooManyValuesError();
          if (byte === 0x5b && isRecordArray()) {
            if (depth + 1 < MAX_RECORD_DEPTH) holdsRecords[depth + 1] = 1;
            shape.records++;
          } else {
            if (depth + 1 < MAX_RECORD_DEPTH) holdsRecords[depth + 1] = 0;
            if (depth === 0) shape.records++;
          }
          depth++;
          named = false;
          break;
        case 0x7d: // }
        case 0x5d: // ]
          if (depth > 0) depth--;
          named = false;
          break;
      }
    }
    if (at < bytes.length) await turn();
  }
  return shape;
}
