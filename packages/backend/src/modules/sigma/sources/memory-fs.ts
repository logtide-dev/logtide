/**
 * The file system the git library works on: a map in memory. Nothing a
 * repository names or holds ever reaches the disk.
 */

const enoent = (path: string) => Object.assign(new Error('ENOENT'), { code: 'ENOENT', path });

const STAT = { mtimeMs: 0, ctimeMs: 0, mtime: new Date(0), ctime: new Date(0), dev: 0, ino: 0, uid: 0, gid: 0 };

function stat(kind: 'file' | 'dir', size: number) {
  return {
    ...STAT,
    size,
    mode: kind === 'file' ? 0o100644 : 0o40000,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => false,
  };
}

/** `onWrite` runs before a file is kept, and may refuse it by throwing. */
export function createMemoryFs(onWrite?: (path: string, data: Buffer) => void) {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>(['/', '.']);

  const addDirs = (path: string) => {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/') || '/');
  };
  const statOf = (path: string) => {
    const file = files.get(path);
    if (file) return stat('file', file.length);
    if (dirs.has(path)) return stat('dir', 0);
    throw enoent(path);
  };

  return {
    promises: {
      async readFile(path: string, options?: BufferEncoding | { encoding?: BufferEncoding }) {
        const data = files.get(path);
        if (!data) throw enoent(path);
        const encoding = typeof options === 'string' ? options : options?.encoding;
        return encoding ? data.toString(encoding) : data;
      },
      async writeFile(path: string, content: Uint8Array | string) {
        const data = Buffer.isBuffer(content) ? content : Buffer.from(content as Uint8Array);
        onWrite?.(path, data);
        addDirs(path.slice(0, path.lastIndexOf('/')) || '/');
        files.set(path, data);
      },
      async unlink(path: string) {
        files.delete(path);
      },
      async readdir(path: string) {
        if (!dirs.has(path)) throw enoent(path);
        const prefix = `${path}/`;
        const names = new Set<string>();
        for (const known of [...files.keys(), ...dirs]) {
          if (known.startsWith(prefix)) names.add(known.slice(prefix.length).split('/')[0]);
        }
        return [...names];
      },
      async mkdir(path: string) {
        addDirs(path);
      },
      async rmdir(path: string) {
        for (const known of [...files.keys()]) if (known.startsWith(`${path}/`)) files.delete(known);
        dirs.delete(path);
      },
      async stat(path: string) {
        return statOf(path);
      },
      async lstat(path: string) {
        return statOf(path);
      },
      async readlink(path: string): Promise<string> {
        throw enoent(path);
      },
      async symlink(_target: string, path: string) {
        throw enoent(path);
      },
    },
  };
}
