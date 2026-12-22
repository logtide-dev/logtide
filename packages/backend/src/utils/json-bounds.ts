/**
 * JSON.parse runs in one stretch, and what it costs follows the number of
 * objects and arrays far more than the bytes: a large body of tiny ones takes
 * seconds and a gigabyte. They are counted in the text first.
 */
import { takingTurns } from './turns.js';

/** A body smaller than this is parsed without looking. */
export const COUNT_FROM_CHARS = 1024 * 1024;
/**
 * Openings of objects and arrays one body may hold, those written inside strings
 * included. 100,000 rich logs have well under 1,000,000.
 */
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

export const needsCounting = (text: string): boolean => text.length > COUNT_FROM_CHARS;

/** Throws TooManyValuesError, giving way to other work while it counts. */
export async function assertParseable(text: string): Promise<void> {
  const turn = takingTurns();
  let count = 0;
  for (const opening of ['{', '[']) {
    for (let at = text.indexOf(opening); at !== -1; at = text.indexOf(opening, at + 1)) {
      if (++count > MAX_OPENINGS) throw new TooManyValuesError();
      if ((count & 0x3fff) === 0) await turn();
    }
  }
}
