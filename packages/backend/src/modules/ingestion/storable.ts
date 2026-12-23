import { cleanJson, inspectJson } from '@logtide/reservoir';

/**
 * A log, span or data point as every storage engine can hold it: without NUL
 * and with lone surrogates (half an emoji, where a text was cut) replaced, in
 * texts, values and keys. The same object when nothing has to change, null
 * when a field is nested over 100 levels: MongoDB and PostgreSQL refuse those,
 * and walking them can overflow the stack.
 *
 * Made before masking, which otherwise would not recognize a secret with a NUL
 * in it that is stored without.
 */
export function storable<T extends object>(record: T): T | null {
  let unsafe = false;
  for (const value of Object.values(record)) {
    const state = inspectJson(value);
    if (state === 'too_deep') return null;
    if (state === 'unsafe') unsafe = true;
  }
  return unsafe ? cleanJson(record) : record;
}

/** The records of a batch that can be stored, and the positions they had; `tooDeep` are the ones of the others. */
export function storableBatch<T extends object>(records: T[]): { records: T[]; positions: number[]; tooDeep: number[] } {
  const out = { records: [] as T[], positions: [] as number[], tooDeep: [] as number[] };
  records.forEach((record, index) => {
    const usable = storable(record);
    if (usable === null) out.tooDeep.push(index);
    else {
      out.records.push(usable);
      out.positions.push(index);
    }
  });
  return out;
}
