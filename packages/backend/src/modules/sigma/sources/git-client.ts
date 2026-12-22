/**
 * Reads the rule files of one commit of a git repository: fetch and object
 * reading only, never a checkout, all in memory. It runs in a thread of its own
 * (source-worker.ts). A repository is read whole or not at all: a file that
 * cannot be read fails the synchronization, it is never taken for a removed one.
 */

import * as git from 'isomorphic-git';
import { SourceError } from './errors.js';
import { GitHttp, type SendRequest, type SourceCredentials } from './git-http.js';
import { SOURCE_LIMITS, type SourceLimits } from './limits.js';
import { memoryToRead } from './memory.js';
import { createMemoryFs } from './memory-fs.js';
import { scanPack } from './pack.js';
import type { RawFile } from './rule-files.js';

export interface GitTarget {
  url: string;
  /** A branch or a tag; null is the default branch of the repository. */
  branch: string | null;
  /** Inside the repository, '' is all of it. */
  folder: string;
  credentials: SourceCredentials | null;
}

export interface GitContent {
  /** The commit itself, also when the reference is an annotated tag. */
  commit: string;
  files: RawFile[];
}

const GITDIR = '/repository';
const YAML_FILE = /\.ya?ml$/i;

export async function readGitRepository(
  target: GitTarget,
  options: {
    send: SendRequest;
    /** Stay on this commit instead of following the branch. */
    pinned?: string | null;
    /** Commits that need no reading: null is returned for the content. */
    known?: string[];
    limits?: SourceLimits;
  }
): Promise<{ commit: string; content: GitContent | null }> {
  const { pinned = null, known = [], limits = SOURCE_LIMITS } = options;
  const http = new GitHttp({ url: target.url, credentials: target.credentials, limits, send: options.send });
  const fs = createMemoryFs((path, data) => {
    if (!path.endsWith('.pack')) return;
    const summary = scanPack(data, limits);
    if (memoryToRead(data.length, summary) > limits.memoryBytes) throw new SourceError('NOT_ENOUGH_MEMORY');
  });
  const repository = { fs, gitdir: GITDIR, cache: {} };

  /** Errors of the library are replaced by the reason we know, or by a general one. */
  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (http.failure) throw new SourceError(http.failure);
      throw error instanceof SourceError ? error : new SourceError('BAD_REPOSITORY');
    } finally {
      http.idle();
    }
  };

  try {
    let commit = pinned;
    let ref = pinned;
    if (!pinned) {
      const found = await guarded(() => resolveBranch(http, target));
      commit = found.commit;
      ref = found.ref;
    }
    if (known.includes(commit!)) return { commit: commit!, content: null };

    const fetched = await guarded(async () => {
      await git.init({ fs, gitdir: GITDIR, bare: true });
      const result = await git.fetch({
        ...repository,
        http,
        url: target.url,
        ref: ref!,
        remoteRef: ref!,
        singleBranch: true,
        depth: 1,
        tags: false,
      });
      if (!result.fetchHead) throw new SourceError('EMPTY_REPOSITORY');
      // Follows an annotated tag to its commit.
      return git.readCommit({ ...repository, oid: result.fetchHead });
    });
    if (pinned && fetched.oid !== pinned) throw new SourceError('COMMIT_NOT_AVAILABLE');

    const files = await guarded(() => readFiles(repository, fetched.commit.tree, target.folder, limits));
    return { commit: fetched.oid, content: { commit: fetched.oid, files } };
  } finally {
    http.close();
  }
}

/** Where the branch, or the tag, is now: a few hundred bytes. */
async function resolveBranch(http: GitHttp, target: GitTarget): Promise<{ ref: string; commit: string }> {
  const wanted = target.branch ? [`refs/heads/${target.branch}`, `refs/tags/${target.branch}`] : ['HEAD'];
  for (const ref of wanted) {
    const refs = await git.listServerRefs({
      http,
      url: target.url,
      prefix: ref,
      peelTags: true,
      protocolVersion: 2,
    });
    const found = refs.find((r) => r.ref === ref);
    const commit = found?.peeled ?? found?.oid;
    if (commit && /^[0-9a-f]{40}$/.test(commit)) return { ref, commit };
  }
  throw new SourceError(target.branch ? 'BRANCH_NOT_FOUND' : 'EMPTY_REPOSITORY');
}

type Repository = { fs: ReturnType<typeof createMemoryFs>; gitdir: string; cache: object };

async function readFiles(
  repository: Repository,
  root: string,
  folder: string,
  limits: SourceLimits
): Promise<RawFile[]> {
  const readTree = async (oid: string) => (await git.readTree({ ...repository, oid })).tree;

  let start = root;
  for (const part of folder.split('/').filter(Boolean)) {
    const entry = (await readTree(start)).find((e) => e.path === part && e.mode === '040000');
    if (!entry) throw new SourceError('FOLDER_NOT_FOUND');
    start = entry.oid;
  }

  const files: RawFile[] = [];
  let entries = 0;
  let text = 0;
  const walk = async (oid: string, prefix: string, depth: number): Promise<void> => {
    if (depth > limits.treeDepth) throw new SourceError('REPOSITORY_TOO_LARGE');
    for (const entry of await readTree(oid)) {
      if (++entries > limits.treeEntries) throw new SourceError('REPOSITORY_TOO_LARGE');
      const path = prefix + entry.path;
      // .github, .gitlab and the like hold no rules.
      if (entry.path.startsWith('.')) continue;
      if (entry.mode === '040000') {
        await walk(entry.oid, `${path}/`, depth + 1);
        continue;
      }
      if (!YAML_FILE.test(entry.path)) continue;
      if (files.length >= limits.files) throw new SourceError('TOO_MANY_FILES');
      if (entry.mode !== '100644' && entry.mode !== '100755') {
        files.push({ path, problem: 'It is a link, not a file, and links are not followed' });
        continue;
      }
      const { blob } = await git.readBlob({ ...repository, oid: entry.oid });
      if (blob.length > limits.fileBytes) {
        files.push({ path, problem: `It is larger than ${limits.fileBytes / 1024} KB` });
        continue;
      }
      text += blob.length;
      if (text > limits.textBytes) throw new SourceError('REPOSITORY_TOO_LARGE');
      files.push({ path, content: blob });
    }
  };
  // Paths stay relative to the repository, so that changing the folder does not rename the rules.
  await walk(start, folder ? `${folder}/` : '', 0);
  return files;
}
