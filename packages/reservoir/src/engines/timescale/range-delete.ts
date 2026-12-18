/**
 * Deletes of a time range that may touch compressed chunks.
 *
 * TimescaleDB decompresses the matching batches of a compressed chunk before it
 * deletes from it, and refuses a statement that would decompress more than
 * timescaledb.max_tuples_decompressed_per_dml_transaction rows (100,000 by
 * default). A purge of a big project hits that limit every time, so the range is
 * cut into pieces that stay below it, each its own short transaction.
 */

/** Rows one piece aims at: under the default limit, with room for the batches a piece only touches in part. */
export const DELETE_PIECE_ROWS = 40_000;
/** A piece this short is not cut again: it runs with the limit lifted. */
export const DELETE_MIN_PIECE_MS = 1_000;

export interface RangeDeleteOps {
  /** Deletes the rows between from and to; lifted runs it without the decompression limit. Returns the rows deleted. */
  run(from: Date, to: Date, lifted: boolean): Promise<number>;
  /** Rows between from and to and the times of the first and last one; null without rows. */
  extent(from: Date, to: Date): Promise<{ rows: number; first: Date; last: Date } | null>;
}

export function isDecompressionLimitError(err: unknown): boolean {
  return err instanceof Error && /tuple decompression limit exceeded/i.test(err.message);
}

/** Cuts [from, to] into equal pieces that share their ends, so no time falls between two of them. */
export function splitRange(from: Date, to: Date, pieces: number): [Date, Date][] {
  const start = from.getTime();
  const span = to.getTime() - start;
  const n = Math.max(1, Math.min(pieces, Math.floor(span / DELETE_MIN_PIECE_MS)));
  const at = (i: number) => (i === n ? to : new Date(start + Math.floor((span * i) / n)));
  return Array.from({ length: n }, (_, i) => [at(i), at(i + 1)]);
}

/** One statement when the limit allows it, pieces when it does not. */
export async function deleteTimeRange(ops: RangeDeleteOps, from: Date, to: Date): Promise<number> {
  try {
    return await ops.run(from, to, false);
  } catch (err) {
    if (!isDecompressionLimitError(err)) throw err;
  }
  const extent = await ops.extent(from, to);
  if (!extent) return 0;
  // The times come back in milliseconds: widen the last one so the rows of its last microseconds are included.
  const first = new Date(Math.max(from.getTime(), extent.first.getTime()));
  const last = new Date(Math.min(to.getTime(), extent.last.getTime() + 1));
  if (last.getTime() - first.getTime() <= DELETE_MIN_PIECE_MS) return ops.run(first, last, true);
  let deleted = 0;
  for (const [a, b] of splitRange(first, last, Math.max(2, Math.ceil(extent.rows / DELETE_PIECE_ROWS)))) {
    deleted += await deleteTimeRange(ops, a, b);
  }
  return deleted;
}
