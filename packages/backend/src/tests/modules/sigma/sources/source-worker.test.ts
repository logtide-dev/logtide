import { describe, it, expect } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { readSource } from '../../../../modules/sigma/sources/run-worker.js';
import { SOURCE_LIMITS } from '../../../../modules/sigma/sources/limits.js';
import { readZip } from '../../../../modules/sigma/sources/zip.js';

function zipOf(files: Record<string, string>, change: (entry: { size: number }) => void = () => {}): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text));
    const entry = { size: Buffer.byteLength(text) };
    change(entry);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(entry.size, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    central.push(head, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

const RULE = 'title: One\nid: abc\nlogsource:\n  product: linux\ndetection:\n  s:\n    a: 1\n  condition: s\n';

describe('the thread that reads a source', () => {
  it('reads a package', async () => {
    const archive = zipOf({ 'version.txt': `Release Date: 2026-07-09\nCommit-Hash: ${'a'.repeat(40)}\n`, 'rules/linux/one.yml': RULE, 'LICENSE.yml': 'x: 1' });
    const { commit, rules } = await readSource({ type: 'package', archive });
    expect(commit).toBe('a'.repeat(40));
    expect(rules!.rules).toMatchObject([{ path: 'rules/linux/one.yml', sigmaId: 'abc', yaml: RULE }]);
    expect(rules!.otherFiles).toEqual([]);
  });

  it('answers with a code, for damaged packages and for private addresses', async () => {
    await expect(readSource({ type: 'package', archive: Buffer.from('not a zip, but long enough to look') })).rejects.toMatchObject({ code: 'BAD_PACKAGE' });
    const target = { url: 'https://127.0.0.1/rules.git', branch: null, folder: '', credentials: { username: 'u', token: 'SECRETTOKEN' } };
    const error = await readSource({ type: 'git', target, pinned: null, known: [], allowPrivate: false, memoryBytes: Infinity, compare: true }).catch((e) => e);
    // The same answer as for a name that does not exist.
    expect(error.code).toBe('NETWORK');
    const unknown = await readSource({ type: 'git', target: { ...target, url: 'https://name.invalid/rules.git' }, pinned: null, known: [], allowPrivate: false, memoryBytes: Infinity, compare: true }).catch((e) => e);
    expect(unknown.message).toBe(error.message);
    expect(`${error.stack}${JSON.stringify(error)}`).not.toContain('SECRETTOKEN');
  });

  it('is ended when its time is up', async () => {
    const archive = zipOf({ 'rules/linux/one.yml': RULE });
    await expect(readSource({ type: 'package', archive }, { timeoutMs: 1 })).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

describe('zip reader', () => {
  it('refuses entries that are not what they say, or too many', () => {
    const lying = zipOf({ 'rules/a.yml': 'x'.repeat(5000) }, (entry) => { entry.size = 10; });
    expect(() => readZip(lying, () => true, SOURCE_LIMITS)).toThrow(expect.objectContaining({ code: 'BAD_PACKAGE' }));
    const two = zipOf({ 'a.yml': 'a: 1', 'b.yml': 'b: 1' });
    expect(readZip(two, (path) => path === 'b.yml', SOURCE_LIMITS).map((f) => f.path)).toEqual(['b.yml']);
    expect(() => readZip(two, () => true, { ...SOURCE_LIMITS, files: 1 })).toThrow(expect.objectContaining({ code: 'BAD_PACKAGE' }));
    expect(() => readZip(two.subarray(10), () => true, SOURCE_LIMITS)).toThrow(expect.objectContaining({ code: 'BAD_PACKAGE' }));
  });
});
