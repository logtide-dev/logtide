import { config } from '../../../config/index.js';
import { credentialsFor } from './credentials.js';
import { SourceError } from './errors.js';
import { availableMemory } from './memory.js';
import { readSource } from './run-worker.js';
import type { SourceReader } from './reading.js';

/** Reads a git repository, in a thread of its own. */
export const readRepository: SourceReader = async (row, known, compareWith) => {
  const credentials = credentialsFor(row);
  if (credentials === 'unreadable') throw new SourceError('TOKEN_UNREADABLE');
  const task = {
    type: 'git' as const,
    target: { url: row.url!, branch: row.branch, folder: row.folder, credentials },
    pinned: row.pinned_commit,
    known,
    allowPrivate: config.SIGMA_REPOSITORIES_ALLOW_PRIVATE,
    memoryBytes: availableMemory(),
    compare: true,
  };
  const { commit, diff } = await readSource(task, { compareWith });
  return diff ? { commit, diff } : { commit, rules: null };
};
