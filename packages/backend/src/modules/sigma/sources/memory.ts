/**
 * How much memory reading a repository takes, and how much there is. Thread and
 * process share it, and the system ends the whole worker when it runs out: a
 * repository that does not fit is refused instead.
 */

import { freemem, totalmem } from 'node:os';
import type { PackSummary } from './pack.js';

const MB = 2 ** 20;
const KB = 1024;
/** Left for the work that goes on meanwhile. */
const RESERVE = 48 * MB;

/** Bytes this process can still take, in its container or on its machine. */
export function availableMemory(): number {
  const limit = process.constrainedMemory();
  const inContainer = limit > 0 && limit < totalmem() ? limit - process.memoryUsage.rss() : Infinity;
  return Math.max(0, Math.min(freemem(), inContainer) - RESERVE);
}

/** Of a download alone: the copies the git library makes of it. */
export function memoryToDownload(bytes: number): number {
  return 80 * MB + 3 * bytes;
}

/**
 * Rounded up from measurements at the limits: the copies of the pack, the index
 * of its objects, what deltas make (the library keeps it), the largest object
 * and the rules read from it.
 */
export function memoryToRead(packBytes: number, pack: PackSummary): number {
  return (
    80 * MB +
    5 * packBytes +
    1.6 * KB * pack.objects +
    28 * KB * Math.min(pack.objects, 5000) +
    pack.fromDeltasBytes +
    4 * pack.largestBytes +
    Math.min(pack.inflatedBytes, 32 * MB)
  );
}
