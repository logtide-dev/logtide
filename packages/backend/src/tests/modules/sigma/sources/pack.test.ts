import { describe, it, expect } from 'vitest';
import { deflateSync } from 'node:zlib';
import { SOURCE_LIMITS } from '../../../../modules/sigma/sources/limits.js';
import { scanPack } from '../../../../modules/sigma/sources/pack.js';
import { blob, objectHeader, packOf, repositoryOf } from './git-server.js';

const scan = (pack: Buffer) => scanPack(pack, SOURCE_LIMITS);
const raw = (...parts: Buffer[]) => ({ oid: '', raw: Buffer.concat(parts) });

function varint(value: number): Buffer {
  const bytes: number[] = [];
  do {
    bytes.push((value % 128) | (value >= 128 ? 128 : 0));
    value = Math.floor(value / 128);
  } while (value > 0);
  return Buffer.from(bytes);
}

describe('pack scan', () => {
  it('measures a good pack, deltas included', () => {
    const { objects } = repositoryOf({ 'a.yml': 'title: a\n', 'rules/b.yml': 'title: b\n' });
    expect(scan(packOf(objects)).objects).toBe(objects.length);

    const base = blob('x'.repeat(100));
    const delta = Buffer.concat([varint(100), varint(5000), Buffer.from([0x90, 100])]);
    const pack = packOf([base, raw(objectHeader('ofs', delta.length), Buffer.from([base.raw.length]), deflateSync(delta))]);
    expect(scan(pack)).toEqual({ objects: 2, inflatedBytes: 5100, largestBytes: 5000, fromDeltasBytes: 5000 });
  });

  it.each([
    ['declares two gigabytes', () => raw(objectHeader('blob', 2 ** 31 - 1), deflateSync(Buffer.alloc(1000)))],
    ['is really too large', () => blob(Buffer.alloc(17 * 2 ** 20))],
    ['is a delta that makes too much', () => {
      const delta = Buffer.concat([varint(10), varint(2 ** 31), Buffer.from([0x90, 10])]);
      return raw(objectHeader('ref', delta.length), Buffer.alloc(20), deflateSync(delta));
    }],
  ])('refuses an object that %s', (_name, object) => {
    expect(() => scan(packOf([object()]))).toThrow(expect.objectContaining({ code: 'REPOSITORY_TOO_LARGE' }));
  });

  it('refuses an object larger than it says, without inflating it all', () => {
    const lying = raw(objectHeader('blob', 100), deflateSync(Buffer.alloc(64 * 2 ** 20), { level: 9 }));
    const before = process.memoryUsage().rss;
    expect(() => scan(packOf([lying]))).toThrow(expect.objectContaining({ code: 'BAD_REPOSITORY' }));
    expect(process.memoryUsage().rss - before).toBeLessThan(40 * 2 ** 20);
  });

  it('adds up what all the objects make', () => {
    const big = blob(Buffer.alloc(15 * 2 ** 20));
    expect(() => scan(packOf(Array(40).fill(big)))).toThrow(expect.objectContaining({ code: 'REPOSITORY_TOO_LARGE' }));
  });

  it('refuses a count nobody could mean, and damaged packs', () => {
    const good = packOf([blob('title: a\n')]);
    expect(() => scan(packOf([blob('a')], 0xffffffff))).toThrow(expect.objectContaining({ code: 'REPOSITORY_TOO_LARGE' }));
    expect(() => scan(packOf([blob('a')], 3))).toThrow(expect.objectContaining({ code: 'BAD_REPOSITORY' }));
    expect(() => scan(good.subarray(0, good.length - 24))).toThrow(expect.objectContaining({ code: 'BAD_REPOSITORY' }));
    expect(() => scan(Buffer.from('<html>not a pack at all, only a page</html>'))).toThrow(expect.objectContaining({ code: 'BAD_REPOSITORY' }));
    const broken = Buffer.from(good);
    broken.fill(0x5a, 14, 20);
    expect(() => scan(broken)).toThrow(expect.objectContaining({ code: 'BAD_REPOSITORY' }));
  });
});
