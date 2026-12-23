/**
 * The thread that reads one source and ends. Downloading, unpacking, reading
 * thousands of YAML files and comparing them with the rules there are happen
 * here, away from the thread that evaluates everybody's logs. It touches neither
 * the database nor the configuration, and answers with rules, with differences
 * or with one of our error codes, never with an error text.
 */

import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';
import { diffSource, type SourceDiff } from './diff.js';
import { codeOf, SourceError, type SourceErrorCode } from './errors.js';
import { readGitRepository, type GitTarget } from './git-client.js';
import { guardedSend } from './git-http.js';
import { SOURCE_LIMITS } from './limits.js';
import type { DiffInput } from './reading.js';
import { readRuleFiles, type SourceRules } from './rule-files.js';
import { whyItWouldStop } from './would-stop.js';
import { readZip } from './zip.js';

export type SourceTask =
  | {
      type: 'git'; target: GitTarget; pinned: string | null; known: string[]; allowPrivate: boolean; memoryBytes: number;
      /** Answer with the differences: it asks for the rules there are once it has read the new ones. */
      compare: boolean;
    }
  | { type: 'package'; archive: Uint8Array };

/** Both are null when the commit is one already known. */
export interface SourceContent {
  commit: string;
  rules: SourceRules | null;
  diff: SourceDiff | null;
}

export type SourceAnswer =
  | { step: 'compare'; sigmaIds: string[] }
  | { step: 'done'; content: SourceContent }
  | { step: 'failed'; code: SourceErrorCode };

const answer = (message: SourceAnswer) => parentPort!.postMessage(message);

async function run(task: SourceTask): Promise<SourceContent> {
  if (task.type === 'git') {
    const { commit, content } = await readGitRepository(task.target, {
      send: guardedSend(task.allowPrivate), pinned: task.pinned, known: task.known,
      limits: { ...SOURCE_LIMITS, memoryBytes: task.memoryBytes },
    });
    if (!content) return { commit, rules: null, diff: null };
    const rules = rulesOf(content.files);
    return task.compare ? { commit, rules: null, diff: await compare(rules) } : { commit, rules, diff: null };
  }
  const files = readZip(Buffer.from(task.archive), (path) => path === 'version.txt' || /^rules[^/]*\/.*\.ya?ml$/i.test(path), SOURCE_LIMITS);
  const version = files.find((file) => file.path === 'version.txt')?.content.toString('utf8') ?? '';
  return {
    commit: /Commit-Hash:\s*([0-9a-f]{40})/.exec(version)?.[1] ?? '',
    rules: rulesOf(files.filter((file) => file.path !== 'version.txt')),
    diff: null,
  };
}

function rulesOf(files: Parameters<typeof readRuleFiles>[0]): SourceRules {
  const { tooMuch, ...rules } = readRuleFiles(files, SOURCE_LIMITS.rules);
  if (tooMuch) throw new SourceError(tooMuch === 'rules' ? 'TOO_MANY_FILES' : 'RULES_TOO_LARGE');
  return rules;
}

async function compare(rules: SourceRules): Promise<SourceDiff> {
  const input = once(parentPort!, 'message') as Promise<[DiffInput]>;
  answer({ step: 'compare', sigmaIds: rules.rules.map((rule) => rule.sigmaId).filter((id): id is string => id !== null) });
  const [{ stored, options }] = await input;
  return diffSource(stored, rules, options, whyItWouldStop);
}

// The library starts work it does not wait for: its failure must not end the thread without an answer.
process.on('unhandledRejection', () => {});

run(workerData as SourceTask).then(
  (content) => answer({ step: 'done', content }),
  (error) => answer({ step: 'failed', code: codeOf(error) })
);
