/**
 * Reads the header of every object of a git pack, inflating each one alone,
 * before the git library indexes it: the library inflates everything a pack
 * declares, and a few kilobytes can declare gigabytes.
 */

import { inflateSync } from 'node:zlib';
import { SourceError } from './errors.js';
import type { SourceLimits } from './limits.js';

export interface PackSummary {
  objects: number;
  inflatedBytes: number;
  largestBytes: number;
  /** Of inflatedBytes, what is made by applying deltas. */
  fromDeltasBytes: number;
}

const OFS_DELTA = 6;
const REF_DELTA = 7;
const HEADER_BYTES = 12;
const TRAILER_BYTES = 20;

export function scanPack(
  pack: Buffer,
  limits: Pick<SourceLimits, 'objects' | 'objectBytes' | 'inflatedBytes'>
): PackSummary {
  if (pack.length < HEADER_BYTES + TRAILER_BYTES || pack.toString('latin1', 0, 4) !== 'PACK') {
    throw new SourceError('BAD_REPOSITORY');
  }
  const objects = pack.readUInt32BE(8);
  if (objects > limits.objects) throw new SourceError('REPOSITORY_TOO_LARGE');

  const end = pack.length - TRAILER_BYTES;
  let position = HEADER_BYTES;
  let inflatedBytes = 0;
  let largestBytes = 0;
  let fromDeltasBytes = 0;
  const next = (): number => {
    if (position >= end) throw new SourceError('BAD_REPOSITORY');
    return pack[position++];
  };

  for (let i = 0; i < objects; i++) {
    let byte = next();
    const type = (byte >> 4) & 7;
    let length = byte & 15;
    let factor = 16;
    for (let more = 0; byte & 128; more++) {
      if (more >= 4) throw new SourceError('REPOSITORY_TOO_LARGE');
      byte = next();
      length += (byte & 127) * factor;
      factor *= 128;
    }
    if (type === 0 || type === 5) throw new SourceError('BAD_REPOSITORY');
    if (length > limits.objectBytes) throw new SourceError('REPOSITORY_TOO_LARGE');
    if (type === OFS_DELTA) {
      do byte = next();
      while (byte & 128);
    } else if (type === REF_DELTA) {
      position += 20;
    }
    if (position >= end) throw new SourceError('BAD_REPOSITORY');

    const { data, consumed } = inflateOne(pack.subarray(position, end), length);
    position += consumed;

    let size = length;
    if (type === OFS_DELTA || type === REF_DELTA) {
      size = deltaResultSize(data);
      if (size > limits.objectBytes) throw new SourceError('REPOSITORY_TOO_LARGE');
      fromDeltasBytes += size;
    }
    inflatedBytes += size;
    largestBytes = Math.max(largestBytes, size);
    if (inflatedBytes > limits.inflatedBytes) throw new SourceError('REPOSITORY_TOO_LARGE');
  }
  return { objects, inflatedBytes, largestBytes, fromDeltasBytes };
}

/** Never writes more than the length the object declares. */
function inflateOne(input: Buffer, length: number): { data: Buffer; consumed: number } {
  let result: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    result = inflateSync(input, {
      maxOutputLength: Math.max(length, 1),
      chunkSize: Math.max(64, Math.min(length + 64, 65_536)),
      info: true,
    }) as unknown as typeof result;
  } catch {
    throw new SourceError('BAD_REPOSITORY');
  }
  if (result.buffer.length !== length) throw new SourceError('BAD_REPOSITORY');
  return { data: result.buffer, consumed: result.engine.bytesWritten };
}

/** A delta starts with the size of its base and the size of what it makes. */
function deltaResultSize(delta: Buffer): number {
  let at = 0;
  const readSize = (): number => {
    let value = 0;
    let factor = 1;
    for (let more = 0; more < 5; more++) {
      if (at >= delta.length) throw new SourceError('BAD_REPOSITORY');
      const byte = delta[at++];
      value += (byte & 127) * factor;
      factor *= 128;
      if (!(byte & 128)) return value;
    }
    throw new SourceError('BAD_REPOSITORY');
  };
  readSize();
  return readSize();
}
