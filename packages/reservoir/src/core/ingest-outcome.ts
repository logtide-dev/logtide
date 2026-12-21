import type { IngestResult } from './types.js';

/** Checks findRefused makes at most: enough for a batch of 512 rows that are all refused. */
export const MAX_ROW_CHECKS = 1_024;
/** And for this long at most: a slow database is not kept busy looking for rows. */
const ROW_CHECKS_MS = 5_000;

/**
 * True when a write has to be made again as a whole: nothing was stored, or it
 * is not known what was. False when every row is stored or listed in
 * `unstored`, and sending the batch again would store the others twice.
 */
export function isWriteFailed(result: Pick<IngestResult, 'ingested' | 'failed' | 'unstored'>): boolean {
  if (!(result.failed > 0)) return false;
  if (!result.unstored) return true;
  return result.ingested === 0 && result.unstored.some((row) => !row.refused);
}

/** The result of a write in which only `refused` rows are missing. */
export function storedExcept(total: number, refused: number[], startedAt: number): IngestResult {
  return {
    ingested: total - refused.length,
    failed: refused.length,
    durationMs: Date.now() - startedAt,
    ...(refused.length > 0 ? { unstored: refused.map((index) => ({ index, refused: true })) } : {}),
  };
}

/** The result of a write that failed as a whole. */
export function notStored(total: number, err: unknown, startedAt: number): IngestResult {
  const { type, code } = (err ?? {}) as { type?: unknown; code?: unknown };
  const label = [type, code].find((v) => typeof v === 'string' || typeof v === 'number');
  return {
    ingested: 0,
    failed: total,
    durationMs: Date.now() - startedAt,
    errors: [
      {
        index: 0,
        error: err instanceof Error ? err.message : String(err),
        ...(label !== undefined ? { code: String(label) } : {}),
      },
    ],
  };
}

/**
 * The rows the database refuses for what they contain, of a batch it refused
 * as a whole. `accepts` tells whether it takes rows [start, end) and rejects
 * for any other error, which ends the search. Halves are tried left to right,
 * and every row that is not refused is accepted exactly once. Rejects when the
 * search costs too much.
 */
export async function findRefused(
  count: number,
  accepts: (start: number, end: number) => Promise<boolean>,
): Promise<number[]> {
  const refused: number[] = [];
  const deadline = Date.now() + ROW_CHECKS_MS;
  let checks = 0;

  const search = async (start: number, end: number): Promise<void> => {
    if (end - start === 1) {
      refused.push(start);
      return;
    }
    const middle = start + Math.ceil((end - start) / 2);
    for (const [from, to] of [[start, middle], [middle, end]]) {
      if (++checks > MAX_ROW_CHECKS || Date.now() > deadline) {
        throw new Error('The database refused too many rows of the batch to tell them apart');
      }
      if (!(await accepts(from, to))) await search(from, to);
    }
  };

  await search(0, count);
  return refused;
}
