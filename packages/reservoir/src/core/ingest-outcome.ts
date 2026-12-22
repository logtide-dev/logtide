import type { IngestResult, UnstoredRow } from './types.js';

/** Checks findRefused makes at most. */
export const MAX_ROW_CHECKS = 1_024;
/** And for this long at most: a slow database is not kept busy looking for rows. */
const ROW_CHECKS_MS = 5_000;
/** Ranges above this are halved widest first, the others one after the other. */
const NARROW_ROWS = 128;

/**
 * True when a write has to be made again as a whole: nothing was stored, or it
 * is not known what was. False when every row is stored or listed in
 * `unstored`, and sending the batch again would store the others twice. Rows
 * the search did not reach never ask for the batch again: it would end the
 * same way each time.
 */
export function isWriteFailed(result: Pick<IngestResult, 'ingested' | 'failed' | 'unstored'>): boolean {
  if (!(result.failed > 0)) return false;
  if (!result.unstored) return true;
  return result.ingested === 0 && result.unstored.some((row) => !row.refused && row.reason !== 'unsearched');
}

/** The result of a write in which only `unstored` rows are missing. */
export function storedExcept(total: number, unstored: UnstoredRow[], startedAt: number): IngestResult {
  return {
    ingested: total - unstored.length,
    failed: unstored.length,
    durationMs: Date.now() - startedAt,
    ...(unstored.length > 0 ? { unstored: [...unstored].sort((a, b) => a.index - b.index) } : {}),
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
 * for any other error, which ends the search. Every row that is not listed is
 * accepted exactly once, but in no order. A search that costs too much stops:
 * the rows it did not get to are `unsearched`, accepted by nobody. Wide ranges
 * go first, so that those are the neighbours of refused rows.
 */
export async function findRefused(
  count: number,
  accepts: (start: number, end: number) => Promise<boolean>,
  maxChecks = MAX_ROW_CHECKS,
): Promise<UnstoredRow[]> {
  const unstored: UnstoredRow[] = [];
  const deadline = Date.now() + ROW_CHECKS_MS;
  let checks = 0;
  /** Ranges that hold a refused row; `inferred` when the database did not say so of the range itself. */
  const open: Array<{ start: number; end: number; inferred: boolean }> = [{ start: 0, end: count, inferred: false }];

  while (open.length > 0 && checks < maxChecks && Date.now() < deadline) {
    const { start, end, inferred } = open[0].end - open[0].start > NARROW_ROWS ? open.shift()! : open.pop()!;
    if (end - start === 1) {
      // An error about the size of the batch as a whole must not cost its last row.
      if (inferred && (checks++, await accepts(start, end))) continue;
      unstored.push({ index: start, refused: true });
      continue;
    }
    const middle = start + Math.ceil((end - start) / 2);
    checks++;
    if (await accepts(start, middle)) {
      open.push({ start: middle, end, inferred: true });
      continue;
    }
    open.push({ start, end: middle, inferred: false });
    checks++;
    if (!(await accepts(middle, end))) open.push({ start: middle, end, inferred: false });
  }

  for (const { start, end, inferred } of open) {
    for (let index = start; index < end; index++) {
      const refused = end - start === 1 && !inferred;
      unstored.push(refused ? { index, refused } : { index, refused: false, reason: 'unsearched' });
    }
  }
  return unstored;
}
