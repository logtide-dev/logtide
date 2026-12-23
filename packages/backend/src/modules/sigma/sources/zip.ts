/** Reads the files of a zip archive in memory, within limits. Only what the SigmaHQ packages use. */

import { inflateRawSync } from 'node:zlib';
import { SourceError } from './errors.js';
import type { SourceLimits } from './limits.js';

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export function readZip(
  archive: Buffer,
  wanted: (path: string) => boolean,
  limits: Pick<SourceLimits, 'fileBytes' | 'textBytes' | 'files'>
): { path: string; content: Buffer }[] {
  try {
    return read(archive, wanted, limits);
  } catch (error) {
    // Offsets out of the archive, damaged data: all the same to whoever asked.
    throw error instanceof SourceError ? error : new SourceError('BAD_PACKAGE');
  }
}

function read(archive: Buffer, wanted: (path: string) => boolean, limits: Pick<SourceLimits, 'fileBytes' | 'textBytes' | 'files'>) {
  // The end record is last, after at most 64 KB of comment.
  let end = archive.length - 22;
  const first = Math.max(0, end - 65_535);
  while (end >= first && archive.readUInt32LE(end) !== END) end--;
  if (end < first) throw new SourceError('BAD_PACKAGE');

  const entries = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const files: { path: string; content: Buffer }[] = [];
  let total = 0;
  for (let i = 0; i < entries; i++) {
    if (archive.readUInt32LE(at) !== CENTRAL) throw new SourceError('BAD_PACKAGE');
    const method = archive.readUInt16LE(at + 10);
    const packed = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const local = archive.readUInt32LE(at + 42);
    const path = archive.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    if (path.endsWith('/') || !wanted(path)) continue;

    total += size;
    if (size > limits.fileBytes || total > limits.textBytes || files.length >= limits.files) {
      throw new SourceError('BAD_PACKAGE');
    }
    if (archive.readUInt32LE(local) !== LOCAL) throw new SourceError('BAD_PACKAGE');
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + packed);
    const content =
      method === 0 ? Buffer.from(data) : method === 8 ? inflateRawSync(data, { maxOutputLength: Math.max(size, 1) }) : null;
    if (!content || content.length !== size) throw new SourceError('BAD_PACKAGE');
    files.push({ path, content });
  }
  return files;
}
