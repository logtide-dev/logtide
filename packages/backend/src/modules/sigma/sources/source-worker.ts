/**
 * The thread that reads one source and ends. Downloading, unpacking and reading
 * thousands of YAML files happen here, away from the thread that evaluates
 * everybody's logs. It touches neither the database nor the configuration, and
 * answers with rules or with one of our error codes, never with an error text.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { codeOf, SourceError, type SourceErrorCode } from './errors.js';
import { readGitRepository, type GitTarget } from './git-client.js';
import { guardedSend } from './git-http.js';
import { SOURCE_LIMITS } from './limits.js';
import { readRuleFiles, type SourceRules } from './rule-files.js';
import { readZip } from './zip.js';

export type SourceTask =
  | { type: 'git'; target: GitTarget; pinned: string | null; known: string[]; allowPrivate: boolean; memoryBytes: number }
  | { type: 'package'; archive: Uint8Array };

/** `rules` is null when the commit is one already known. */
export interface SourceContent {
  commit: string;
  rules: SourceRules | null;
}

export type SourceAnswer = { ok: true; content: SourceContent } | { ok: false; code: SourceErrorCode };

async function run(task: SourceTask): Promise<SourceContent> {
  if (task.type === 'git') {
    const { commit, content } = await readGitRepository(task.target, {
      send: guardedSend(task.allowPrivate), pinned: task.pinned, known: task.known,
      limits: { ...SOURCE_LIMITS, memoryBytes: task.memoryBytes },
    });
    return { commit, rules: content && rulesOf(content.files) };
  }
  const files = readZip(Buffer.from(task.archive), (path) => path === 'version.txt' || /^rules[^/]*\/.*\.ya?ml$/i.test(path), SOURCE_LIMITS);
  const version = files.find((file) => file.path === 'version.txt')?.content.toString('utf8') ?? '';
  return {
    commit: /Commit-Hash:\s*([0-9a-f]{40})/.exec(version)?.[1] ?? '',
    rules: rulesOf(files.filter((file) => file.path !== 'version.txt')),
  };
}

function rulesOf(files: Parameters<typeof readRuleFiles>[0]): SourceRules {
  const { tooMany, ...rules } = readRuleFiles(files, SOURCE_LIMITS.rules);
  if (tooMany) throw new SourceError('TOO_MANY_FILES');
  return rules;
}

const answer = (message: SourceAnswer) => parentPort!.postMessage(message);

// The library starts work it does not wait for: its failure must not end the thread without an answer.
process.on('unhandledRejection', () => {});

run(workerData as SourceTask).then(
  (content) => answer({ ok: true, content }),
  (error) => answer({ ok: false, code: codeOf(error) })
);
