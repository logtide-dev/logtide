/**
 * The git library queues in memory every packet the server sends next to the
 * pack. Progress messages are dropped here, before it sees them, and packets
 * are counted: a flood of tiny ones ended the process.
 */

import { SourceError } from './errors.js';

const PROGRESS = 2;
const FAILURE = 3;

/**
 * Passes on the packets of a git-upload-pack answer without the progress
 * messages. A failure the server reports becomes an error of ours, without
 * its text.
 */
export async function* filterPackets(
  source: AsyncIterable<Uint8Array>,
  maxPackets: number
): AsyncGenerator<Buffer> {
  let pending: Buffer = Buffer.alloc(0);
  let packets = 0;
  for await (const chunk of source) {
    pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
    const kept: Buffer[] = [];
    let at = 0;
    while (pending.length - at >= 4) {
      const header = pending.toString('latin1', at, at + 4);
      if (!/^[0-9a-f]{4}$/i.test(header)) throw new SourceError('BAD_REPOSITORY');
      const declared = parseInt(header, 16);
      // Below 4 it is a marker (flush, delimiter, end), four bytes long.
      const size = Math.max(declared, 4);
      if (pending.length - at < size) break;
      if (++packets > maxPackets) throw new SourceError('REPOSITORY_TOO_LARGE');
      const packet = pending.subarray(at, at + size);
      at += size;
      if (size > 4) {
        if (packet[4] === PROGRESS) continue;
        if (packet[4] === FAILURE || packet.toString('latin1', 4, 8) === 'ERR ') {
          throw new SourceError(aboutMissingCommit(packet) ? 'COMMIT_NOT_AVAILABLE' : 'SERVER_ERROR');
        }
      }
      kept.push(packet);
    }
    pending = pending.subarray(at);
    if (kept.length > 0) yield Buffer.concat(kept);
  }
  if (pending.length > 0) throw new SourceError('BAD_REPOSITORY');
}

/** What git answers when asked for a commit it does not have or does not serve. */
function aboutMissingCommit(packet: Buffer): boolean {
  return /not our ref|unadvertised object|bad object|not a valid object/i.test(packet.toString('latin1', 4, 260));
}
