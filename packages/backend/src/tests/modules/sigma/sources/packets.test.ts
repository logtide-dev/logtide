import { describe, it, expect } from 'vitest';
import { filterPackets } from '../../../../modules/sigma/sources/packets.js';
import { band, FLUSH, packet } from './git-server.js';

async function collect(chunks: Iterable<Buffer> | AsyncIterable<Buffer>, max = 1000): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of filterPackets(chunks as AsyncIterable<Buffer>, max)) parts.push(part);
  return Buffer.concat(parts);
}

describe('packets of a git server', () => {
  it('drops progress and passes on the rest, however the bytes are cut', async () => {
    const data = band(1, Buffer.from('pack bytes'));
    const all = Buffer.concat([packet('NAK\n'), band(2, Buffer.from('Counting')), data, band(2, Buffer.from('Done')), FLUSH]);
    const wanted = Buffer.concat([packet('NAK\n'), data, FLUSH]);
    expect(await collect([all])).toEqual(wanted);
    expect(await collect(Array.from(all, (byte) => Buffer.from([byte])))).toEqual(wanted);
  });

  it('stops an endless flood of progress without holding it', async () => {
    let sent = 0;
    async function* flood() {
      const chunk = Buffer.concat(Array(10_000).fill(packet(Buffer.from([2, 46]))));
      for (;;) {
        sent += 10_000;
        yield chunk;
      }
    }
    const before = process.memoryUsage().rss;
    await expect(collect(flood(), 200_000)).rejects.toMatchObject({ code: 'REPOSITORY_TOO_LARGE' });
    expect(sent).toBeLessThanOrEqual(220_000);
    expect(process.memoryUsage().rss - before).toBeLessThan(150 * 2 ** 20);
  });

  it('counts markers and empty packets too', async () => {
    await expect(collect([Buffer.concat(Array(1001).fill(FLUSH))])).rejects.toMatchObject({ code: 'REPOSITORY_TOO_LARGE' });
    await expect(collect([Buffer.concat(Array(1001).fill(packet(Buffer.from([1]))))])).rejects.toMatchObject({ code: 'REPOSITORY_TOO_LARGE' });
  });

  it('replaces what the server says of a failure', async () => {
    const said = 'fatal: got Basic c2VjcmV0';
    for (const failure of [band(3, Buffer.from(said)), packet(`ERR ${said}`)]) {
      const error = await collect([failure]).catch((e) => e);
      expect(error).toMatchObject({ code: 'SERVER_ERROR' });
      expect(String(error.stack)).not.toContain('c2VjcmV0');
    }
    await expect(collect([packet('ERR upload-pack: not our ref abc')])).rejects.toMatchObject({ code: 'COMMIT_NOT_AVAILABLE' });
  });

  it('refuses what is not a packet and an answer cut short', async () => {
    await expect(collect([Buffer.from('<html>')])).rejects.toMatchObject({ code: 'BAD_REPOSITORY' });
    await expect(collect([band(1, Buffer.from('pack')).subarray(0, 6)])).rejects.toMatchObject({ code: 'BAD_REPOSITORY' });
  });
});
