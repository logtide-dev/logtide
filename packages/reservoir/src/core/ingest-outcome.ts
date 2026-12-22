import { createHash } from 'node:crypto';
import type { IngestResult, UnstoredRow } from './types.js';

/** Checks findRefused makes at most. The rows it did not get to then are reported as not stored. */
export const MAX_ROW_CHECKS = 1_024;
/**
 * And for this long at most. A database that cannot make the checks in time is
 * slow, which says nothing about the rows: the write fails as a whole, and is
 * made again. Within the 10 seconds an OpenTelemetry exporter waits.
 */
export const ROW_CHECKS_MS = 7_000;
/** Ranges above this are halved widest first, the others one after the other. */
const NARROW_ROWS = 128;
/** So many suspects are asked about one by one: halving would take twice as many checks when most are refused. */
const MAX_SINGLE_SUSPECTS = 256;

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

/** The search for refused rows ran out of time. */
export class RowSearchTimeoutError extends Error {
  readonly code = 'row_search_timeout';

  constructor() {
    super('The database is too slow to tell the refused rows of a batch apart');
    this.name = 'RowSearchTimeoutError';
  }
}

export interface RowSearchOptions {
  /** Where the rows start that are likely to be the refused ones, when the batch is ordered like that. */
  suspectsFrom?: number;
  maxChecks?: number;
  budgetMs?: number;
  /** Told about each row that is found, also when the search does not get to its end. */
  onRefused?: (index: number) => void;
}

/**
 * The rows the database refuses for what they contain, of a batch it refused
 * as a whole. `accepts` tells whether it takes rows [start, end) and rejects
 * for any other error, which ends the search. Every row that is not listed is
 * accepted exactly once, but in no order.
 *
 * A search that needs too many checks stops: the rows it did not get to are
 * `unsearched`, accepted by nobody. Wide ranges go first, so that those are the
 * neighbours of refused rows. One that takes too long rejects.
 */
export async function findRefused(
  count: number,
  accepts: (start: number, end: number) => Promise<boolean>,
  { suspectsFrom = 0, maxChecks = MAX_ROW_CHECKS, budgetMs = ROW_CHECKS_MS, onRefused }: RowSearchOptions = {},
): Promise<UnstoredRow[]> {
  const unstored: UnstoredRow[] = [];
  const startedAt = Date.now();
  let checks = 0;
  /** Ranges that hold a refused row; `inferred` when the database did not say so of the range itself. */
  const open: Array<{ start: number; end: number; inferred: boolean }> = [];
  const refuse = (index: number) => {
    unstored.push({ index, refused: true });
    onRefused?.(index);
  };
  const check = (start: number, end: number): Promise<boolean> => {
    if (Date.now() - startedAt >= budgetMs) {
      for (const range of open) if (range.end - range.start === 1 && !range.inferred) onRefused?.(range.start);
      throw new RowSearchTimeoutError();
    }
    checks++;
    return accepts(start, end);
  };

  if (suspectsFrom > 0 && suspectsFrom < count) {
    if (!(await check(0, suspectsFrom))) open.push({ start: 0, end: suspectsFrom, inferred: false });
    if (!(await check(suspectsFrom, count))) {
      const single = count - suspectsFrom <= MAX_SINGLE_SUSPECTS;
      if (count - suspectsFrom === 1 || !single) open.push({ start: suspectsFrom, end: count, inferred: false });
      else for (let index = suspectsFrom; index < count; index++) open.push({ start: index, end: index + 1, inferred: true });
    }
  } else {
    open.push({ start: 0, end: count, inferred: false });
  }

  while (open.length > 0 && checks < maxChecks) {
    // After a quarter of its time without a row it goes straight for one: found, it is not looked for again.
    const straight = unstored.length === 0 && Date.now() - startedAt >= budgetMs / 4;
    const { start, end, inferred } = !straight && open[0].end - open[0].start > NARROW_ROWS ? open.shift()! : open.pop()!;
    if (end - start === 1) {
      // Inferred: an error about the size of the batch as a whole must not cost its last row.
      if (!inferred || !(await check(start, end))) refuse(start);
      continue;
    }
    const middle = start + Math.ceil((end - start) / 2);
    if (await check(start, middle)) {
      open.push({ start: middle, end, inferred: true });
      continue;
    }
    open.push({ start, end: middle, inferred: false });
    if (!(await check(middle, end))) open.push({ start: middle, end, inferred: false });
  }

  for (const { start, end, inferred } of open) {
    for (let index = start; index < end; index++) {
      if (end - start === 1 && !inferred) refuse(index);
      else unstored.push({ index, refused: false, reason: 'unsearched' });
    }
  }
  return unstored;
}

const REMEMBERED_ROWS = 50_000;
const REMEMBERED_MS = 15 * 60_000;

/**
 * Rows the database refused a moment ago. A search that ran out of time makes
 * its batch come back, and what it found is left out at once then: each try
 * gets further, so that a batch with many bad rows ends on a slow database too.
 */
export class RefusedRows {
  private readonly seen = new Map<string, number>();

  has(row: object): boolean {
    if (this.seen.size === 0) return false;
    const until = this.seen.get(fingerprint(row));
    return until !== undefined && until > Date.now();
  }

  add(row: object): void {
    if (this.seen.size >= REMEMBERED_ROWS) this.seen.delete(this.seen.keys().next().value!);
    this.seen.set(fingerprint(row), Date.now() + REMEMBERED_MS);
  }
}

/** Without what the server fills in, which differs at each try. */
function fingerprint(row: object): string {
  const { time: _t, id: _i, metric_id: _m, ingested_at: _a, ...content } = row as Record<string, unknown>;
  return createHash('sha256').update(JSON.stringify(content)).digest('base64');
}
