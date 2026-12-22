import { describe, it, expect } from 'vitest';
import { readGitRepository, type GitTarget } from '../../../../modules/sigma/sources/git-client.js';
import { SOURCE_LIMITS, type SourceLimits } from '../../../../modules/sigma/sources/limits.js';
import { band, blob, commit, fakeGitServer, FLUSH, gitObject, packet, repositoryOf, tag, tree, type FakeRepository, type PackObject, type TreeEntry } from './git-server.js';

const TOKEN = 'SECRETTOKEN';
const ENCODED = Buffer.from(`user:${TOKEN}`).toString('base64');
const target = (extra: Partial<GitTarget> = {}): GitTarget => ({
  url: 'https://git.example.com/team/rules.git', branch: 'main', folder: '',
  credentials: { username: 'user', token: TOKEN }, ...extra,
});

async function read(repository: FakeRepository, extra: Partial<GitTarget> = {}, options: { pinned?: string; known?: string[]; limits?: Partial<SourceLimits> } = {}) {
  const server = fakeGitServer(repository);
  const outcome = await readGitRepository(target(extra), {
    send: server.send, pinned: options.pinned, known: options.known, limits: { ...SOURCE_LIMITS, ...options.limits },
  }).then(
    (result) => ({ result, code: null as string | null }),
    (error) => {
      const dump = [error.message, error.stack, JSON.stringify(error), JSON.stringify(Object.getOwnPropertyNames(error).map((k) => String((error as any)[k]))), String(error.cause)].join('\n');
      expect(dump).not.toContain(TOKEN);
      expect(dump).not.toContain(ENCODED);
      expect(error.name).toBe('SourceError');
      return { result: null, code: error.code as string };
    }
  );
  return { ...outcome, seen: server.seen };
}

const simple = (files: Record<string, string | Buffer>, extra: TreeEntry[] = [], more: PackObject[] = []): FakeRepository & { head: string } => {
  const { head, objects } = repositoryOf(files, extra);
  return { head, refs: { 'refs/heads/main': head }, objects: [...objects, ...more] };
};
const paths = (r: Awaited<ReturnType<typeof read>>) => r.result!.content!.files.map((f) => f.path);

describe('git client', () => {
  it('reads the YAML files of the branch, with their paths from the root', async () => {
    const repository = simple({ 'README.md': '#', 'a.yml': 'title: a\n', 'rules/win/b.yaml': 'title: b\n', '.github/ci.yml': 'on: push' });
    const all = await read(repository);
    expect(all.result!.commit).toBe(repository.head);
    expect(paths(all)).toEqual(['a.yml', 'rules/win/b.yaml']);
    expect(paths(await read(repository, { folder: 'rules/win' }))).toEqual(['rules/win/b.yaml']);
    expect((await read(repository, { folder: 'gone' })).code).toBe('FOLDER_NOT_FOUND');
  });

  it('sends the token to the server of the repository, in the header only', async () => {
    const { seen } = await read(simple({ 'a.yml': 'title: a\n' }));
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen.map((r) => r.authorization))).toEqual(new Set([`Basic ${ENCODED}`]));
    expect(seen.map((r) => r.url).join()).not.toContain(TOKEN);
    const open = await read(simple({ 'a.yml': 'title: a\n' }), { credentials: null });
    expect(open.seen.every((r) => r.authorization === null)).toBe(true);
  });

  it('downloads nothing when the branch has not moved', async () => {
    const repository = simple({ 'a.yml': 'title: a\n' });
    const { result, seen } = await read(repository, {}, { known: [repository.head] });
    expect(result).toEqual({ commit: repository.head, content: null });
    expect(seen.every((r) => r.method === 'GET')).toBe(true);
  });

  it('follows the default branch, and tags to their commit', async () => {
    const repository = simple({ 'a.yml': 'title: a\n' });
    expect((await read(repository, { branch: null })).result!.commit).toBe(repository.head);
    const annotated = tag(repository.head, 'v1');
    const tagged = { ...repository, refs: { ...repository.refs, 'refs/tags/v1': annotated.oid }, peeled: { 'refs/tags/v1': repository.head }, objects: [...repository.objects, annotated] };
    const result = await read(tagged, { branch: 'v1' });
    expect(result.result!.commit).toBe(repository.head);
    expect(paths(result)).toEqual(['a.yml']);
  });

  it('stays on a commit, or says that the server does not offer it', async () => {
    const old = repositoryOf({ 'old.yml': 'title: old\n' });
    const repository = simple({ 'a.yml': 'title: a\n' }, [], old.objects);
    expect(paths(await read({ ...repository, extraCommits: [old.head] }, {}, { pinned: old.head }))).toEqual(['old.yml']);
    expect((await read(repository, {}, { pinned: old.head })).code).toBe('COMMIT_NOT_AVAILABLE');
  });

  it('never follows links, and reports them', async () => {
    const secret = blob('/etc/passwd');
    const { result } = await read(simple({ 'a.yml': 'title: a\n', 'big.yml': 'x'.repeat(600_000) }, [['120000', 'link.yml', secret.oid], ['160000', 'sub.yml', 'a'.repeat(40)]], [secret]));
    const files = result!.content!.files;
    expect(files.filter((f) => 'content' in f).map((f) => f.path)).toEqual(['a.yml']);
    expect(files.filter((f) => 'problem' in f).map((f) => f.path).sort()).toEqual(['big.yml', 'link.yml', 'sub.yml']);
  });

  it('fails as a whole when one file cannot be read', async () => {
    const t = tree([['100644', 'gone.yml', 'b'.repeat(40)]]);
    const c = commit(t.oid);
    expect((await read({ refs: { 'refs/heads/main': c.oid }, objects: [c, t] })).code).toBe('BAD_REPOSITORY');
  });

  it.each<[string, Partial<FakeRepository>, string]>([
    ['a missing branch', { refs: { 'refs/heads/other': 'c'.repeat(40) } }, 'BRANCH_NOT_FOUND'],
    ['an empty repository', { refs: {} }, 'BRANCH_NOT_FOUND'],
    ['a redirect', { respond: () => new Response(null, { status: 302, headers: { location: 'https://10.0.0.1/' } }) }, 'REDIRECT'],
    ['a refused token, repeated by the server', { respond: (_u, init) => new Response(`no: ${new Headers(init.headers).get('authorization')}`, { status: 401 }) }, 'AUTH'],
    ['a missing repository', { respond: () => new Response('no', { status: 404 }) }, 'NOT_FOUND'],
    ['a broken server', { respond: () => new Response('no', { status: 502 }) }, 'SERVER_ERROR'],
    ['a web page', { respond: () => new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } }) }, 'BAD_REPOSITORY'],
    ['a dead connection', { respond: () => { throw new TypeError(`fetch failed ${TOKEN}`); } }, 'NETWORK'],
    ['a failure that repeats the token', { answer: () => [band(3, Buffer.from(`fatal ${TOKEN}`)), FLUSH] }, 'SERVER_ERROR'],
    ['a pack cut short', { answer: (pack) => [band(1, pack.subarray(0, pack.length - 30)), FLUSH] }, 'BAD_REPOSITORY'],
    ['garbage', { answer: () => [band(1, Buffer.alloc(500, 7)), FLUSH] }, 'BAD_REPOSITORY'],
  ])('maps %s', async (_name, change, code) => {
    expect((await read({ ...simple({ 'a.yml': 'title: a\n' }), ...change })).code).toBe(code);
  });

  it('says a private or missing repository is not found when there is no token', async () => {
    const refused = { ...simple({}), respond: () => new Response('no', { status: 401 }) };
    expect((await read(refused, { credentials: null })).code).toBe('NOT_FOUND');
  });

  it('stops an endless pack and an endless list of branches', async () => {
    const endless = async function* () { for (;;) yield band(1, Buffer.alloc(65_000)); };
    expect((await read({ ...simple({}), answer: endless }, {}, { limits: { downloadBytes: 2 ** 20 } })).code).toBe('DOWNLOAD_TOO_LARGE');
    const lines = async function* () { yield packet('# service=git-upload-pack\n'); yield FLUSH; for (let i = 0; ; i++) yield packet(`${'c'.repeat(40)} refs/heads/b${i}${i ? '' : '\0side-band-64k shallow'}\n`); };
    const refs = { ...simple({}), respond: () => new Response(ReadableStream.from(lines()), { headers: { 'content-type': 'application/x-git-upload-pack-advertisement' } }) };
    expect((await read(refs, {}, { limits: { refsBytes: 2 ** 20 } })).code).toBe('REPOSITORY_TOO_LARGE');
  });

  it('gives up on a server that trickles or says nothing', async () => {
    const limits = { slowWindowMs: 50, slowBytes: 1000 };
    const drip = async function* () { for (;;) { yield band(1, Buffer.from('P')); await new Promise((r) => setTimeout(r, 10)); } };
    expect((await read({ ...simple({}), answer: drip }, {}, { limits })).code).toBe('TOO_SLOW');
  });

  it('stops folders inside folders, and too many files', async () => {
    let level = tree([]);
    const objects = [level];
    for (let i = 0; i < 10; i++) {
      level = tree(Array.from({ length: 10 }, (_, n) => ['40000', `d${n}`, level.oid] as TreeEntry));
      objects.push(level);
    }
    const c = commit(level.oid);
    expect((await read({ refs: { 'refs/heads/main': c.oid }, objects: [c, ...objects] }, {}, { limits: { treeEntries: 5000 } })).code).toBe('REPOSITORY_TOO_LARGE');
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`r${i}.yml`, 'title: a\n']));
    expect((await read(simple(many), {}, { limits: { files: 10 } })).code).toBe('TOO_MANY_FILES');
  });

  it('refuses what does not fit in the memory there is, before it takes it', async () => {
    const repository = simple({ 'a.yml': 'title: a\n', 'big.bin': Buffer.alloc(15 * 2 ** 20) });
    expect((await read(repository, {}, { limits: { memoryBytes: 200 * 2 ** 20 } })).result).not.toBeNull();
    expect((await read(repository, {}, { limits: { memoryBytes: 150 * 2 ** 20 } })).code).toBe('NOT_ENOUGH_MEMORY');
    const endless = async function* () { for (;;) yield band(1, Buffer.alloc(65_000)); };
    const cut = await read({ ...simple({}), answer: endless }, {}, { limits: { memoryBytes: 90 * 2 ** 20 } });
    expect(cut.code).toBe('NOT_ENOUGH_MEMORY');
  });

  it('refuses names that leave the folder', async () => {
    const x = gitObject('blob', Buffer.from('title: x\n'));
    expect((await read(simple({ 'a.yml': 'a: 1' }, [['100644', '..', x.oid]], [x]))).code).toBe('BAD_REPOSITORY');
  });
});
