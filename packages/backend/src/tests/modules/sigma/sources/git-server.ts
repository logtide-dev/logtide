/**
 * A git server made of functions: builds packs by hand, so that they can also
 * be wrong on purpose. No sockets and no git program.
 */
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import type { SendRequest } from '../../../../modules/sigma/sources/git-http.js';

const TYPES = { commit: 1, tree: 2, blob: 3, tag: 4, ofs: 6, ref: 7 } as const;
type ObjectType = keyof typeof TYPES;

export interface PackObject {
  oid: string;
  raw: Buffer;
}

export function objectHeader(type: ObjectType, length: number): Buffer {
  const bytes: number[] = [];
  let byte = (TYPES[type] << 4) | length % 16;
  let rest = Math.floor(length / 16);
  while (rest > 0) {
    bytes.push(byte | 128);
    byte = rest % 128;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return Buffer.from(bytes);
}

export function gitObject(type: 'commit' | 'tree' | 'blob' | 'tag', data: Buffer): PackObject {
  return {
    oid: createHash('sha1').update(`${type} ${data.length}\0`).update(data).digest('hex'),
    raw: Buffer.concat([objectHeader(type, data.length), deflateSync(data)]),
  };
}

export type TreeEntry = [mode: string, name: string, oid: string];

export const blob = (content: string | Buffer) => gitObject('blob', Buffer.from(content));
export const tree = (entries: TreeEntry[]) =>
  gitObject('tree', Buffer.concat(entries.map(([mode, name, oid]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, 'hex')]))));
export const commit = (treeOid: string, message = 'm') =>
  gitObject('commit', Buffer.from(`tree ${treeOid}\nauthor a <a@a> 0 +0000\ncommitter a <a@a> 0 +0000\n\n${message}\n`));
export const tag = (commitOid: string, name: string) =>
  gitObject('tag', Buffer.from(`object ${commitOid}\ntype commit\ntag ${name}\ntagger a <a@a> 0 +0000\n\n${name}\n`));

/** Commit, tree and blobs of a flat or nested set of files. */
export function repositoryOf(files: Record<string, string | Buffer>, extra: TreeEntry[] = []): { head: string; objects: PackObject[] } {
  const objects: PackObject[] = [];
  const build = (entries: Record<string, string | Buffer>, more: TreeEntry[]): PackObject => {
    const here: TreeEntry[] = [...more];
    const folders = new Map<string, Record<string, string | Buffer>>();
    for (const [path, content] of Object.entries(entries)) {
      const slash = path.indexOf('/');
      if (slash < 0) {
        const b = blob(content);
        objects.push(b);
        here.push(['100644', path, b.oid]);
      } else {
        const name = path.slice(0, slash);
        folders.set(name, { ...folders.get(name), [path.slice(slash + 1)]: content });
      }
    }
    for (const [name, inside] of folders) here.push(['40000', name, build(inside, []).oid]);
    const t = tree(here.sort((a, b) => (a[1] < b[1] ? -1 : 1)));
    objects.push(t);
    return t;
  };
  const root = build(files, extra);
  const head = commit(root.oid, JSON.stringify(Object.keys(files)));
  const unique = [...new Map(objects.map((o) => [o.oid, o])).values()];
  return { head: head.oid, objects: [head, ...unique] };
}

export function packOf(objects: PackObject[], declared = objects.length): Buffer {
  const header = Buffer.alloc(12);
  header.write('PACK', 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(declared, 8);
  const body = Buffer.concat([header, ...objects.map((o) => o.raw)]);
  return Buffer.concat([body, createHash('sha1').update(body).digest()]);
}

export function packet(data: string | Buffer): Buffer {
  const bytes = Buffer.from(data as string);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, '0')), bytes]);
}
export const FLUSH = Buffer.from('0000');
export function band(channel: 1 | 2 | 3, data: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < data.length; i += 65_000) {
    parts.push(packet(Buffer.concat([Buffer.from([channel]), data.subarray(i, i + 65_000)])));
  }
  return Buffer.concat(parts);
}

export interface FakeRepository {
  /** Reference name to object id; the first one is HEAD. */
  refs: Record<string, string>;
  /** Annotated tags: reference name to the commit. */
  peeled?: Record<string, string>;
  objects: PackObject[];
  /** Commits the server gives although no reference points at them. */
  extraCommits?: string[];
  /** Replaces the packets with the pack. */
  answer?: (pack: Buffer) => AsyncIterable<Buffer> | Iterable<Buffer>;
  /** Answers every request with this. */
  respond?: (url: string, init: RequestInit) => Response | undefined;
}

export interface SeenRequest {
  url: string;
  method: string;
  authorization: string | null;
}

const streamOf = (chunks: AsyncIterable<Buffer> | Iterable<Buffer>) => ReadableStream.from(chunks as AsyncIterable<Buffer>);

/** Speaks protocol version 1 only, which the library also uses to fetch. */
export function fakeGitServer(repository: FakeRepository): { send: SendRequest; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const send: SendRequest = async (url, init) => {
    seen.push({ url, method: init.method ?? 'GET', authorization: new Headers(init.headers).get('authorization') });
    const special = repository.respond?.(url, init);
    if (special) return special;
    if (url.includes('/info/refs')) {
      const refs = Object.entries(repository.refs);
      const lines: Buffer[] = [];
      const capabilities = 'side-band-64k shallow ofs-delta allow-reachable-sha1-in-want symref=HEAD:' + (refs[0]?.[0] ?? '');
      const all = refs.length > 0 ? [['HEAD', refs[0][1]], ...refs] : [];
      for (const [i, [name, oid]] of all.entries()) {
        lines.push(packet(`${oid} ${name}${i === 0 ? `\0${capabilities}` : ''}\n`));
        const commitOid = repository.peeled?.[name];
        if (commitOid) lines.push(packet(`${commitOid} ${name}^{}\n`));
      }
      if (all.length === 0) lines.push(packet(`${'0'.repeat(40)} capabilities^{}\0${capabilities}\n`));
      return new Response(streamOf([packet('# service=git-upload-pack\n'), FLUSH, ...lines, FLUSH]), {
        headers: { 'content-type': 'application/x-git-upload-pack-advertisement' },
      });
    }
    const body = Buffer.from(init.body as Uint8Array).toString('latin1');
    const wanted = /want ([0-9a-f]{40})/.exec(body)?.[1] ?? '';
    const offered = [...Object.values(repository.refs), ...(repository.extraCommits ?? [])].includes(wanted);
    const packets = !offered
      ? [packet(`ERR upload-pack: not our ref ${wanted}`)]
      : [packet(`shallow ${wanted}\n`), FLUSH, packet('NAK\n'), ...(repository.answer ? [] : [band(2, Buffer.from('Counting objects\n')), band(1, packOf(repository.objects)), FLUSH])];
    async function* answer() {
      yield* packets;
      if (offered && repository.answer) yield* repository.answer(packOf(repository.objects));
    }
    return new Response(streamOf(answer()), { headers: { 'content-type': 'application/x-git-upload-pack-result' } });
  };
  return { send, seen };
}
