/**
 * One synchronization, from what a source holds now to the rules of the
 * organization: works out the differences, applies them or sets them aside for
 * a review, and records what happened. SigmaHQ and git repositories only differ
 * in how they are read.
 */

import { setImmediate as nextTurn } from 'node:timers/promises';
import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { auditLogService } from '../../audit-log/service.js';
import { missingRoom } from '../organization-size.js';
import { SigmaParser } from '@logtide/sigma-engine/internals';
import { loadedBytes } from '../rule-size.js';
import { countChanges, saveEntries, saveSyncRun } from '../sync-results.js';
import { applyChanges, emptyResult, type AppliedChanges, type ApplyTarget } from './apply.js';
import { Claim, claimNext, releaseAbandoned, RETRY_MS, type SourceRow } from './claims.js';
import { diffSource, type SourceChange, type SourceDiff } from './diff.js';
import { codeOf, isTransient, SOURCE_ERRORS, SourceError, type SourceErrorCode } from './errors.js';
import { noRoomMessage, tellFailure, tellHeld, tellNoRoom, tellPaused, tellStopped, tellWaiting, type NoticeSource } from './notices.js';
import { readRepository } from './repository-reader.js';
import type { CompareWith, SourceReader } from './reading.js';
import { askAgain, originOf, replaceWaiting, runsOf } from './runs.js';
import { readSigmaHQ } from './sigmahq-source.js';
import { confirmUnchanged, loadStoredRules, titlesElsewhere, withTextBefore } from './stored-rules.js';
import { whyItWouldStop } from './would-stop.js';

/** A passing failure is told to the admins only when it lasts. */
const TELL_AFTER_MS = 3 * 60 * 60_000;
/** After a day it is tried again only once a night. */
const RETRY_FOR_MS = 24 * 60 * 60_000;

const READERS: Record<SourceRow['kind'], SourceReader> = { git: readRepository, sigmahq: readSigmaHQ };

const noticeOf = (row: SourceRow): NoticeSource => ({ ...originOf(row), name: row.kind === 'git' ? `"${row.name}"` : 'SigmaHQ' });
const auditTarget = (row: SourceRow) => ({ type: 'rule_source', id: row.id });

const running = new Set<SourceRow['kind']>();
const held = new Set<Claim>();

let stopping = false;

/** The worker is about to stop: it takes no more sources, and another one can start over at once what it leaves. */
export async function letGoOfSources(): Promise<void> {
  stopping = true;
  await Promise.all([...held].map((claim) => claim.release({ next_check_at: new Date() }).catch(() => false)));
}

/** Synchronizes every source of a kind that is due, one after the other. Does nothing while it is at work already. */
export async function runDueSources(
  kind: SourceRow['kind'],
  options: { reader?: SourceReader; shouldStop?: () => boolean } = {}
): Promise<number> {
  if (stopping || running.has(kind)) return 0;
  running.add(kind);
  try {
    for (const { row, paused } of await releaseAbandoned()) await recordAbandoned(row, paused);
    let done = 0;
    while (!stopping && !options.shouldStop?.()) {
      const row = await claimNext(kind);
      if (!row) break;
      const claim = new Claim(row);
      held.add(claim);
      try {
        await syncClaimed(claim, options.reader ?? READERS[kind]);
      } finally {
        held.delete(claim);
      }
      done++;
    }
    return done;
  } finally {
    running.delete(kind);
  }
}

/** Never throws: whatever goes wrong becomes the state of the source. */
export async function syncClaimed(claim: Claim, reader: SourceReader): Promise<void> {
  const { row } = claim;
  try {
    const commit = (await applyAccepted(claim)) ?? (await takeChanges(claim, reader));
    await claim.release({
      last_success_at: new Date(),
      last_error: null,
      failing_since: null,
      failure_notified_at: null,
      ...(commit ? { current_commit: commit } : {}),
    });
  } catch (error) {
    // The code only: an error of the database repeats the values of the query.
    const code = codeOf(error);
    const detail = (error as { code?: unknown } | null)?.code;
    console.error('[SigmaSources] Source %s failed: %s (%s)', row.id, code, typeof detail === 'string' ? detail : 'unknown');
    await recordFailure(claim, code).catch(() => console.error('[SigmaSources] Could not record the failure of source %s', row.id));
  }
}

/** The commit the rules are now at, or null when they stay where they were. */
async function takeChanges(claim: Claim, reader: SourceReader): Promise<string | null> {
  const { row } = claim;
  const origin = originOf(row);
  const startedAt = new Date();
  const last = await runsOf(row)
    .select(['id', 'commit_hash', 'state', 'removed'])
    .where('state', 'in', ['waiting', 'dismissed', 'applied'])
    .where('success', '=', true)
    .orderBy('started_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  // Proposed or dismissed already, and nothing has been applied since.
  const settled = last && last.state !== 'applied' ? last : null;
  const known = [row.current_commit, settled?.commit_hash ?? null].filter((c): c is string => c !== null);

  let titles = new Map<string, string>();
  let releasedAt: Date | null = null;
  const compareWith: CompareWith = async (sigmaIds) => {
    const stored = await loadStoredRules(origin, releasedAt);
    titles = new Map(stored.map((rule) => [rule.id, rule.title]));
    const isRepository = row.kind === 'git';
    return {
      stored,
      options: { addNew: isRepository, elsewhere: isRepository ? await titlesElsewhere(origin, sigmaIds) : undefined },
    };
  };

  const reading = await reader(row, known, compareWith);
  await claim.renew();
  if (!reading) return null;
  let diff: SourceDiff;
  if ('diff' in reading) {
    diff = reading.diff;
  } else {
    if (!reading.rules) {
      // Back where the rules are: what was proposed meanwhile no longer applies.
      if (reading.commit === row.current_commit) {
        const waiting = await runsOf(row).select('commit_hash').where('state', '=', 'waiting').where('decided_at', 'is', null).executeTakeFirst();
        if (waiting && waiting.commit_hash !== reading.commit) await replaceWaiting(row);
      }
      return null;
    }
    releasedAt = reading.publishedAt ?? null;
    const { rules } = reading.rules;
    const { stored, options } = await compareWith(rules.flatMap((rule) => rule.sigmaId ?? []));
    diff = diffSource(stored, reading.rules, options, whyItWouldStop);
  }
  if (row.kind === 'git') {
    // The rules this commit does not have any more stay, and count.
    const replacedNow = diff.changes.filter((c) => c.ruleId && ['added', 'changed', 'moved'].includes(c.kind)).map((c) => c.ruleId!);
    const missing = await missingRoom(row.organization_id, { loaded: diff.bytes, text: diff.textBytes }, [...diff.unchanged, ...replacedNow]);
    if (missing > 0) throw new SourceError('TOO_MUCH_FOR_ORGANIZATION');
  }
  const changes = await withTextBefore(row.organization_id, diff.changes);
  const something = changes.some((change) => change.kind !== 'invalid');
  const base = {
    organizationId: row.organization_id, projectId: row.project_id, repositoryId: origin.repositoryId,
    commitHash: reading.commit, previousCommit: row.current_commit, startedAt, skipped: diff.unchanged.length,
  };

  const asked = await askedAbout(row);
  const replaced = await replaceWaiting(row);
  // Accepted while this was being read: that comes first, this one next time.
  if (await acceptedRun(row)) {
    await comeBackNow(row);
    return null;
  }
  const propose = (proposed: SourceChange[]) =>
    saveSyncRun({
      ...base, startedAt: new Date(), state: 'waiting', success: true, imported: 0, failed: countChanges(proposed).invalid,
      entries: entriesOfInvalid(proposed), changes: proposed,
    });
  const news = (held: SourceChange[]) => held.some((change) => !asked.has(change.ruleId!));

  if (something && row.update_mode === 'review') {
    const runId = await propose(changes);
    if (!replaced || news(changes.filter((change) => change.hold))) await tellWaiting(noticeOf(row), runId);
    return null;
  }

  const result = emptyResult();
  const free = changes.filter((change) => !change.hold);
  try {
    await applyChanges(targetOf(claim, reading.commit, null), free, result);
    await confirmUnchanged(origin, reading.commit, diff.unchanged);
  } catch (error) {
    if (result.done.length > 0) await saveSyncRun({ ...base, ...outcomeOf(result), success: false });
    throw error;
  }
  if (free.length > 0 || row.current_commit === null) {
    const runId = await saveSyncRun({ ...base, ...outcomeOf(result), success: true });
    await recordSynced(row, reading.commit, runId, result);
    if (result.stopped.length > 0) await tellStopped(noticeOf(row), result.stopped, runId);
  }
  // Rules in production go on as they are until someone decides about them.
  const held = await notDismissed(row, [...changes.filter((change) => change.hold), ...result.held]);
  if (held.length > 0) {
    const runId = await propose(held);
    if (news(held)) await tellHeld(noticeOf(row), held.map((change) => titles.get(change.ruleId!) ?? change.title ?? ''), runId);
  }
  return reading.commit;
}

/** The rules the run nobody has decided on asks about. */
async function askedAbout(row: SourceRow): Promise<Set<string>> {
  const changes = await db
    .selectFrom('sigma_sync_changes')
    .select('sigma_rule_id')
    .where('organization_id', '=', row.organization_id)
    .where('sigma_rule_id', 'is not', null)
    .where('run_id', 'in', runsOf(row).select('id').where('state', '=', 'waiting').where('decided_at', 'is', null))
    .execute();
  return new Set(changes.map((change) => change.sigma_rule_id!));
}

/** Without what someone has already dismissed: the same new text, or a rule gone ever since. */
async function notDismissed(row: SourceRow, held: SourceChange[]): Promise<SourceChange[]> {
  if (held.length === 0) return held;
  const dismissed = await db
    .selectFrom('sigma_sync_changes as c')
    .innerJoin('sigma_sync_runs as run', 'run.id', 'c.run_id')
    .innerJoin('sigma_rules as rule', 'rule.id', 'c.sigma_rule_id')
    .select(['c.sigma_rule_id as ruleId', 'c.kind', 'c.after_yaml as afterYaml'])
    .where('c.organization_id', '=', row.organization_id)
    .where('c.run_id', 'in', runsOf(row).select('id').where('state', '=', 'dismissed'))
    .where('c.sigma_rule_id', '=', sql<string>`ANY(${held.map((change) => change.ruleId)}::uuid[])`)
    .where(sql<boolean>`(c.kind <> 'removed' OR rule.last_synced_at IS NULL OR rule.last_synced_at < run.decided_at)`)
    .execute();
  return held.filter(
    (change) => !dismissed.some((d) => d.ruleId === change.ruleId && d.kind === change.kind && d.afterYaml === change.afterYaml)
  );
}

/** A run someone has accepted, applied exactly as it was shown to them. One that no longer fits waits for them again. */
async function applyAccepted(claim: Claim): Promise<string | null> {
  const { row } = claim;
  const run = await acceptedRun(row);
  if (!run) return null;
  const rows = await db
    .selectFrom('sigma_sync_changes')
    .selectAll()
    .where('organization_id', '=', row.organization_id)
    .where('run_id', '=', run.id)
    .orderBy('id')
    .execute();
  const changes: SourceChange[] = rows.map((c) => ({
    kind: c.kind, path: c.path, previousPath: c.previous_path, position: c.position, sigmaId: c.sigma_id,
    title: c.title, ruleId: c.sigma_rule_id, beforeYaml: c.before_yaml, afterYaml: c.after_yaml, message: c.message,
  }));
  // Those are already among the entries of the run.
  const toApply = changes.filter((change) => change.kind !== 'invalid');
  const missing = row.kind === 'git' ? await missingRoomNow(row, run.commit_hash!, toApply) : 0;
  if (missing > 0) {
    await claim.renew();
    if (await askAgain(row.organization_id, run.id)) await recordNoRoom(row, run.id, missing);
    return null;
  }
  const result = emptyResult();
  await applyChanges({ ...targetOf(claim, run.commit_hash!, run.decided_by), reviewed: true }, toApply, result);

  const refused = result.done.filter((change) => change.kind === 'invalid').length;
  const { imported, unsupported } = outcomeOf(result);
  await db
    .updateTable('sigma_sync_runs')
    .set({ state: 'applied', imported, unsupported, failed: run.invalid + refused, finished_at: new Date() })
    .where('organization_id', '=', row.organization_id)
    .where('id', '=', run.id)
    .execute();
  await saveEntries(row.organization_id, run.id, result.entries);
  if (row.kind === 'git') {
    await sql`
      UPDATE sigma_sync_changes c SET sigma_rule_id = r.id
      FROM sigma_rules r
      WHERE c.organization_id = ${row.organization_id} AND c.run_id = ${run.id}
        AND c.kind = 'added' AND c.sigma_rule_id IS NULL
        AND r.organization_id = ${row.organization_id} AND r.repository_id = ${row.id}
        AND r.repository_path = c.path AND r.repository_position = c.position
    `.execute(db);
  }
  await recordSynced(row, run.commit_hash!, run.id, result);
  return run.commit_hash;
}

async function recordNoRoom(row: SourceRow, runId: string, missing: number): Promise<void> {
  await saveEntries(row.organization_id, runId, [{ status: 'error', rule: 'SYNC_PROCESS', message: noRoomMessage(missing) }]);
  await auditLogService.record({
    action: 'rulesource.sync_failed',
    target: auditTarget(row),
    outcome: 'failure',
    organizationId: row.organization_id,
    metadata: { name: row.name, code: 'TOO_MUCH_FOR_ORGANIZATION', runId, missingBytes: missing },
  });
  await tellNoRoom(noticeOf(row), missing, runId);
}

/** Bytes the accepted changes no longer have room for: other sources may have grown since they were shown. */
async function missingRoomNow(row: SourceRow, commit: string, changes: SourceChange[]): Promise<number> {
  const adding = { loaded: 0, text: 0 };
  for (const { afterYaml } of changes) {
    if (afterYaml === null) continue;
    adding.loaded += loadedBytes(SigmaParser.parse(afterYaml).rule ?? {});
    adding.text += Buffer.byteLength(afterYaml);
    // A large rule takes milliseconds to read, and the worker has other work.
    await nextTurn();
  }
  // Those the same run had written already, if it was cut short, are among the changes.
  const written = await db
    .selectFrom('sigma_rules')
    .select('id')
    .where('organization_id', '=', row.organization_id)
    .where('repository_id', '=', row.id)
    .where('repository_commit', '=', commit)
    .where('repository_path', '=', sql<string>`ANY(${changes.filter((c) => !c.ruleId).map((c) => c.path)}::text[])`)
    .execute();
  const replaced = changes.filter((c) => c.ruleId && c.afterYaml !== null).map((c) => c.ruleId!);
  return missingRoom(row.organization_id, adding, [...replaced, ...written.map((r) => r.id)]);
}

function acceptedRun(row: SourceRow) {
  return runsOf(row)
    .select(['id', 'commit_hash', 'decided_by', 'invalid'])
    .where('state', '=', 'waiting')
    .where('decided_at', 'is not', null)
    .executeTakeFirst();
}

function comeBackNow(row: SourceRow) {
  return db
    .updateTable('sigma_repositories')
    .set({ next_check_at: new Date() })
    .where('id', '=', row.id)
    .where('organization_id', '=', row.organization_id)
    .execute();
}

function targetOf(claim: Claim, commit: string, userId: string | null): ApplyTarget {
  const { row } = claim;
  return {
    ...originOf(row), projectId: row.project_id, commit, initialState: row.initial_state, userId, stillInCharge: claim.renew,
  };
}

function outcomeOf(result: AppliedChanges) {
  const { added, changed, removed, invalid } = countChanges(result.done);
  return {
    imported: added + changed + removed,
    failed: invalid,
    unsupported: result.entries.filter((entry) => entry.status === 'unsupported').length,
    entries: result.entries,
    changes: result.done,
  };
}

const entriesOfInvalid = (changes: SourceChange[]) =>
  changes
    .filter((change) => change.kind === 'invalid')
    .map((change) => ({
      status: 'error' as const, rule: change.path, title: change.title, sigmaRuleId: change.ruleId, message: change.message ?? '',
    }));

async function recordSynced(row: SourceRow, commit: string, runId: string, result: AppliedChanges): Promise<void> {
  await auditLogService.record({
    action: 'rulesource.synced',
    target: auditTarget(row),
    organizationId: row.organization_id,
    metadata: {
      name: row.name, commit, runId, ...countChanges(result.done),
      turnedOff: result.stopped.slice(0, 50).map((rule) => rule.id),
    },
  });
}

/** @internal for tests: as in a process that has just started. */
export function startTakingSources(): void {
  stopping = false;
}

async function recordAbandoned(row: SourceRow, paused: boolean): Promise<void> {
  await auditLogService.record({
    action: 'rulesource.sync_failed',
    target: auditTarget(row),
    outcome: 'failure',
    organizationId: row.organization_id,
    metadata: { name: row.name, code: 'INTERRUPTED', paused },
  });
  if (paused) await tellPaused(noticeOf(row));
}

async function recordFailure(claim: Claim, code: SourceErrorCode): Promise<void> {
  const { row } = claim;
  const now = new Date();
  const since = row.failing_since ? new Date(row.failing_since) : now;
  const lasting = now.getTime() - since.getTime();
  const tell = row.failure_notified_at === null && (!isTransient(code) || lasting >= TELL_AFTER_MS);
  const retrySoon = isTransient(code) && lasting < RETRY_FOR_MS;
  const kept = await claim.release({
    last_error: code,
    failing_since: since,
    ...(tell ? { failure_notified_at: now } : {}),
    ...(retrySoon ? { next_check_at: sql<Date>`LEAST(next_check_at, ${new Date(now.getTime() + RETRY_MS)}::timestamptz)` } : {}),
  });
  // Lost to another worker, or the source was removed: not ours to tell.
  if (!kept) return;
  if (row.last_error !== code) {
    await saveSyncRun({
      ...originOf(row), projectId: row.project_id, commitHash: '', previousCommit: row.current_commit, startedAt: now,
      success: false, imported: 0, failed: 0, skipped: 0,
      entries: [{ status: 'error', rule: 'SYNC_PROCESS', message: SOURCE_ERRORS[code] }],
    });
    await auditLogService.record({
      action: 'rulesource.sync_failed',
      target: auditTarget(row),
      outcome: 'failure',
      organizationId: row.organization_id,
      metadata: { name: row.name, code },
    });
  }
  if (tell) await tellFailure(noticeOf(row), code);
}
