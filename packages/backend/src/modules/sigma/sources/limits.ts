/**
 * What one synchronization may use. The limits hold for a repository that is
 * hostile on purpose: a small valid pack can ask for gigabytes, and the memory
 * limit of a worker thread does not cover Buffers.
 */

const MB = 2 ** 20;

export interface SourceLimits {
  /** Memory it may take (memory.ts). Infinity: not known, not checked. */
  memoryBytes: number;
  /** Bytes received, answers of every request together. */
  downloadBytes: number;
  /** The list of branches and tags. */
  refsBytes: number;
  /** One object, inflated. */
  objectBytes: number;
  /** All the objects of the pack, inflated. */
  inflatedBytes: number;
  objects: number;
  packets: number;
  /** One YAML file. */
  fileBytes: number;
  /** Text of all the rules together, kept in memory at once. */
  textBytes: number;
  files: number;
  /** Rules, counting every document of every file. */
  rules: number;
  treeEntries: number;
  treeDepth: number;
  /** The whole synchronization; then its thread is terminated. */
  totalMs: number;
  /** A transfer that brings less than slowBytes in slowWindowMs is given up. */
  slowWindowMs: number;
  slowBytes: number;
}

export const SOURCE_LIMITS: SourceLimits = {
  memoryBytes: Infinity,
  downloadBytes: 50 * MB,
  refsBytes: 16 * MB,
  objectBytes: 16 * MB,
  inflatedBytes: 512 * MB,
  objects: 500_000,
  packets: 200_000,
  fileBytes: 512 * 1024,
  textBytes: 32 * MB,
  files: 5_000,
  rules: 5_000,
  treeEntries: 100_000,
  treeDepth: 16,
  totalMs: 5 * 60_000,
  slowWindowMs: 60_000,
  slowBytes: 64 * 1024,
};

/**
 * Heap of the thread that reads a source. Small on purpose: with more, it only
 * collects garbage later and takes a third more memory from the worker.
 */
export const WORKER_HEAP_MB = 256;
export const WORKER_YOUNG_HEAP_MB = 16;
