/**
 * Writes the changes of a source to the rules of the organization. Each rule is
 * written on its own, with its version, so a rule the database refuses does not
 * hold back the others; a run cut short is completed by the next one, because
 * the differences are worked out again from what is stored.
 *
 * What belongs to the organization is never written here: severity, projects,
 * recipients, exceptions, channels, samples and the state of the rules it has.
 */

import { sql } from 'kysely';
import type { SigmaRuleState } from '@logtide/shared';
import { CapabilityError } from '../../../capabilities/errors.js';
import { withLimitLockWhenCapped } from '../../../capabilities/index.js';
import { db } from '../../../database/connection.js';
import { MITREMapper } from '../mitre-mapper.js';
import { SigmaParser } from '../parser.js';
import { trySamples, type SampleRun } from '../rule-samples.js';
import { assertRoomForRules, closeStoppedAlerts, setRuleState, switchOffWithin } from '../rule-state.js';
import { UPGRADE_QUIET_MS } from '../rule-upgrade.js';
import { recordVersion, yamlOf } from '../rule-versions.js';
import { startingState } from '../service.js';
import { checkRuleSupport, type SupportResult } from '../support-check.js';
import { canRun, planSourceUpdate, supportColumns, unsupportedNotes } from '../support-state.js';
import type { SyncEntry } from '../sync-results.js';
import { isRunning, type ParsedSigmaRule } from '../types.js';
import { goesOnAsItWas, heldAsDoubtful, isKept, turnsOff, type SourceChange } from './diff.js';
import { textHash } from './rule-files.js';

export interface ApplyTarget {
  organizationId: string;
  /** Null = SigmaHQ. */
  repositoryId: string | null;
  /** Project of the rules it adds. */
  projectId: string | null;
  /** Commit or release the changes come from. */
  commit: string;
  initialState: SigmaRuleState;
  /** Who accepted the changes, null when nobody was asked. */
  userId: string | null;
  /** The changes were shown to someone earlier: a rule that is no longer as they saw it is left alone. */
  reviewed?: boolean;
  /** Called now and then; throws when this run is no longer the one in charge. */
  stillInCharge?: () => Promise<void>;
}

export interface AppliedChanges {
  /** What was really written, with the rule each change is about. */
  done: SourceChange[];
  entries: SyncEntry[];
  /** Rules switched off because the source no longer has them. */
  stopped: { id: string; title: string }[];
  /** Left as they were, for a person to decide: the rule was put in production meanwhile. */
  held: SourceChange[];
}

const CHECK_EVERY = 100;

class UnusableRule extends Error {}

export function emptyResult(): AppliedChanges {
  return { done: [], entries: [], stopped: [], held: [] };
}

/**
 * Fills `result` as it goes, so that what was done is known even if it throws.
 *
 * Cut short at any point, it leaves every rule with its state and a place of its
 * own: first the rules that are gone, then all the places at once, then the
 * texts one by one.
 */
export async function applyChanges(target: ApplyTarget, planned: SourceChange[], result: AppliedChanges): Promise<void> {
  const { organizationId } = target;
  await target.stillInCharge?.();
  const refuse = (change: SourceChange, message: string, status: SyncEntry['status'] = 'error') => {
    result.done.push({ ...change, kind: 'invalid', beforeYaml: null, afterYaml: null, message });
    result.entries.push({ status, rule: change.path, title: change.title, sigmaRuleId: change.ruleId, message });
  };

  const current = await rulesNow(target, planned);
  const changes = planned.filter((change) => {
    if (change.kind === 'invalid') {
      refuse(change, change.message ?? '', isKept(change) ? 'unsupported' : 'error');
      return false;
    }
    if (current.inserted.has(change)) {
      result.done.push({ ...change, ruleId: current.inserted.get(change)! });
      return false;
    }
    if (target.reviewed && current.differs(change)) {
      refuse(change, 'The rule has changed since these changes were shown, so it was left as it is', 'warning');
      return false;
    }
    return true;
  });

  const removed = changes.filter((c) => c.kind === 'removed' && c.ruleId);
  if (removed.length > 0) {
    const ids = removed.map((c) => c.ruleId!);
    // Off, never deleted: detections, exceptions and versions stay with it.
    // Someone may have put one in production since the comparison: nobody was asked about that one.
    const { changed } = await setRuleState(
      ids, 'off', { organizationId, userId: target.userId }, { automatic: true, unless: target.reviewed ? undefined : 'production' }
    );
    let gone = db
      .updateTable('sigma_rules')
      .set({ source_removed_at: new Date() })
      .where('organization_id', '=', organizationId)
      .where('id', '=', sql<string>`ANY(${ids}::uuid[])`);
    if (!target.reviewed) gone = gone.where('state', '!=', 'production');
    await gone.execute();
    const left = await db
      .selectFrom('sigma_rules')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
      .where('source_removed_at', 'is', null)
      .execute();
    const kept = new Set(left.map((row) => row.id));
    result.done.push(...removed.filter((c) => !kept.has(c.ruleId!)));
    result.held.push(...removed.filter((c) => kept.has(c.ruleId!)).map((c) => ({ ...c, hold: true })));
    result.stopped.push(...changed.filter((c) => isRunning(c.from)).map((c) => ({ id: c.id, title: c.title })));
  }
  await takePlaces(target, changes);

  const texts = changes.filter((c) => c.kind !== 'removed');
  const firstState = await stateForNew(target, texts.filter((c) => c.kind === 'added' && !c.ruleId).length);
  let off = 0;
  const samples: SampleRun = { full: false };
  for (const [index, change] of texts.entries()) {
    if (index % CHECK_EVERY === 0) await target.stillInCharge?.();
    try {
      if (change.ruleId) {
        const outcome = await updateRule(target, change, result.entries, samples);
        if (outcome === 'updated') result.done.push(change);
        else if (outcome && 'held' in outcome) result.held.push(outcome.held);
        else if (outcome) refuse(change, goesOnAsItWas(outcome.kept), 'unsupported');
      } else if (change.kind === 'added') {
        const added = await addRule(target, change, firstState, result.entries);
        if (added.full) off++;
        result.done.push({ ...change, ruleId: added.id });
      }
    } catch (error) {
      if (!isAboutTheRule(error)) throw error;
      refuse(change, 'The rule could not be saved, so it was left out');
    }
  }
  if (off > 0) {
    result.entries.push({
      status: 'warning', rule: 'SYNC_PROCESS',
      message: `${off} new ${off === 1 ? 'rule was' : 'rules were'} added turned off: the plan has no room for more active rules`,
    });
  }
}

/** The rules the changes are about, as they are now. */
async function rulesNow(target: ApplyTarget, changes: SourceChange[]) {
  const ids = changes.filter((c) => c.ruleId).map((c) => c.ruleId!);
  const rows = target.reviewed && ids.length > 0
    ? await db
        .selectFrom('sigma_rules')
        .selectAll()
        .where('organization_id', '=', target.organizationId)
        .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
        .execute()
    : [];
  const byId = new Map(rows.map((row) => [row.id, { yaml: yamlOf(row), path: target.repositoryId ? row.repository_path : row.sigmahq_path }]));

  // Added already by the same run, before it was cut short.
  const inserted = new Map<SourceChange, string>();
  const added = changes.filter((c) => c.kind === 'added' && !c.ruleId && c.afterYaml !== null);
  if (target.repositoryId && added.length > 0) {
    const there = await db
      .selectFrom('sigma_rules')
      .select(['id', 'repository_path', 'repository_position', 'source_hash'])
      .where('organization_id', '=', target.organizationId)
      .where('repository_id', '=', target.repositoryId)
      .where('repository_commit', '=', target.commit)
      .execute();
    const at = new Map(there.map((row) => [`${row.repository_path}\0${row.repository_position}\0${row.source_hash}`, row.id]));
    for (const change of added) {
      const id = at.get(`${change.path}\0${change.position}\0${textHash(change.afterYaml!)}`);
      if (id) inserted.set(change, id);
    }
  }
  return {
    inserted,
    differs: (change: SourceChange): boolean => {
      const now = change.ruleId ? byId.get(change.ruleId) : undefined;
      if (!now) return false;
      // Or as the same run already left it, before it was cut short.
      const text = change.beforeYaml === null || now.yaml === change.beforeYaml || now.yaml === change.afterYaml;
      const path = now.path === (change.previousPath ?? change.path) || now.path === change.path;
      return !text || !path;
    },
  };
}

/**
 * Gives every rule its place in the files at once. A place holds one rule, so
 * whoever moves, goes away or is in the way of another first gets one that is
 * no place (a negative position); nobody sees that, it is one transaction.
 */
async function takePlaces(target: ApplyTarget, changes: SourceChange[]): Promise<void> {
  const { organizationId, repositoryId } = target;
  if (!repositoryId || changes.length === 0) return;
  const leaving = changes.filter((c) => c.ruleId).map((c) => c.ruleId!);
  const wanted = changes.filter((c) => c.kind !== 'removed');
  const placed = wanted.filter((c) => c.ruleId);
  await db.transaction().execute(async (trx) => {
    await sql`
      UPDATE sigma_rules r
      SET repository_position = places.lowest - places.n
      FROM (
        SELECT id, row_number() OVER (ORDER BY id)::int AS n,
          (SELECT least(0, min(repository_position)) FROM sigma_rules
           WHERE organization_id = ${organizationId} AND repository_id = ${repositoryId}) AS lowest
        FROM sigma_rules
        WHERE organization_id = ${organizationId} AND repository_id = ${repositoryId}
          AND (id = ANY(${leaving}::uuid[]) OR (repository_path, repository_position) IN (
            SELECT * FROM unnest(${wanted.map((c) => c.path)}::text[], ${wanted.map((c) => c.position)}::int[])))
      ) places
      WHERE r.id = places.id AND r.organization_id = ${organizationId}
    `.execute(trx);
    if (placed.length === 0) return;
    await sql`
      UPDATE sigma_rules r
      SET repository_path = places.path, repository_position = places.position
      FROM unnest(${placed.map((c) => c.ruleId!)}::uuid[], ${placed.map((c) => c.path)}::text[], ${placed.map((c) => c.position)}::int[])
        AS places(id, path, position)
      WHERE r.id = places.id AND r.organization_id = ${organizationId} AND r.repository_id = ${repositoryId}
    `.execute(trx);
  });
}

/** The state asked for, or off for all of them when the plan has no room: choosing some would be arbitrary. */
async function stateForNew(target: ApplyTarget, count: number): Promise<{ state: SigmaRuleState; full: boolean }> {
  if (count === 0 || !isRunning(target.initialState)) return { state: target.initialState, full: false };
  try {
    await assertRoomForRules(target.organizationId, count);
    return { state: target.initialState, full: false };
  } catch (error) {
    if (!(error instanceof CapabilityError)) throw error;
    return { state: 'off', full: true };
  }
}

function sourceColumns(target: ApplyTarget, change: SourceChange) {
  const place = target.repositoryId
    ? { repository_path: change.path, repository_position: change.position, repository_commit: target.commit }
    : { sigmahq_path: change.path, sigmahq_commit: target.commit };
  return { ...place, last_synced_at: new Date() };
}

function definitionColumns(rule: ParsedSigmaRule, sigmaId: string | null, yaml: string, support: SupportResult) {
  const mitre = MITREMapper.parseFromTags(rule.tags ?? []);
  const text = (value: unknown) => (value === undefined || value === null || value === '' ? null : String(value));
  const date = rule.date ? new Date(rule.date) : null;
  return {
    sigma_id: sigmaId,
    title: rule.title,
    description: text(rule.description),
    author: text(rule.author),
    date: date && !Number.isNaN(date.getTime()) ? date : null,
    level: rule.level ?? null,
    status: rule.status ?? null,
    logsource: JSON.parse(JSON.stringify(rule.logsource)),
    detection: JSON.parse(JSON.stringify(rule.detection)),
    tags: rule.tags && rule.tags.length > 0 ? rule.tags : null,
    mitre_tactics: mitre.tactics.length > 0 ? mitre.tactics : null,
    mitre_techniques: mitre.techniques.length > 0 ? mitre.techniques : null,
    raw_yaml: yaml,
    source_hash: textHash(yaml),
    ...supportColumns(support),
    conversion_notes: support.supported ? null : unsupportedNotes(support),
  };
}

function parse(change: SourceChange): { rule: ParsedSigmaRule; yaml: string; support: SupportResult } {
  const yaml = change.afterYaml ?? '';
  const { rule } = SigmaParser.parse(yaml);
  // It was read once already, when the differences were worked out.
  if (!rule) throw new UnusableRule();
  return { rule, yaml, support: checkRuleSupport(rule) };
}

function noteUnsupported(change: SourceChange, ruleId: string, support: SupportResult, entries: SyncEntry[]): void {
  if (support.supported) return;
  entries.push({
    status: 'unsupported',
    rule: change.path,
    title: change.title,
    sigmaRuleId: ruleId,
    message: support.problems.map((p) => p.message).join('; '),
  });
}

async function addRule(
  target: ApplyTarget,
  change: SourceChange,
  first: { state: SigmaRuleState; full: boolean },
  entries: SyncEntry[]
): Promise<{ id: string; full: boolean }> {
  const { organizationId } = target;
  const { rule, yaml, support } = parse(change);
  const insert = (state: SigmaRuleState) =>
    db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('sigma_rules')
        .values({
          organization_id: organizationId,
          project_id: target.projectId,
          email_recipients: [],
          webhook_url: null,
          alert_rule_id: null,
          ...definitionColumns(rule, change.sigmaId, yaml, support),
          ...sourceColumns(target, change),
          repository_id: target.repositoryId,
          state,
          state_changed_at: new Date(),
          state_changed_by: target.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await recordVersion(trx, {
        organizationId, ruleId: row.id, yaml, origin: 'created', sourceCommit: target.commit, userId: target.userId,
      });
      return row.id;
    });

  const wanted = startingState(first.state, support);
  let full = first.full && canRun(support);
  let id: string;
  if (!isRunning(wanted)) {
    id = await insert(wanted);
  } else {
    // Counted again with the lock held: someone may be turning on other rules.
    id = await withLimitLockWhenCapped(organizationId, 'sigma.max_active_rules', async () => {
      try {
        await assertRoomForRules(organizationId, 1);
      } catch (error) {
        if (!(error instanceof CapabilityError)) throw error;
        full = true;
      }
      return insert(full ? 'off' : wanted);
    });
  }
  if (change.message) {
    entries.push({ status: 'warning', rule: change.path, title: change.title, sigmaRuleId: id, message: change.message });
  }
  noteUnsupported(change, id, support, entries);
  return { id, full };
}

/**
 * `kept` says why the engine could not run the new text of a rule that runs,
 * which goes on with the one it had. Null when it has been deleted meanwhile.
 */
async function updateRule(
  target: ApplyTarget, change: SourceChange, entries: SyncEntry[], samples: SampleRun
): Promise<'updated' | { kept: string } | { held: SourceChange } | null> {
  const { organizationId } = target;
  const ruleId = change.ruleId!;
  const parsed = change.afterYaml === null ? null : parse(change);

  const outcome = await db.transaction().execute(async (trx) => {
    const existing = await trx
      .selectFrom('sigma_rules')
      .selectAll()
      .where('id', '=', ruleId)
      .where('organization_id', '=', organizationId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) return null;
    if (change.doubtful && !target.reviewed && existing.state === 'production') return { held: heldAsDoubtful(change, existing.title) };
    const write = (columns: Record<string, unknown>) =>
      trx
        .updateTable('sigma_rules')
        .set({ ...columns, ...sourceColumns(target, change), source_removed_at: null })
        .where('id', '=', ruleId)
        .where('organization_id', '=', organizationId)
        .execute();
    if (!parsed) {
      await write({});
      return { kept: null, support: null, stopped: [] };
    }

    const { rule, yaml } = parsed;
    const { support, switchOff, quiet, startsIgnoring } = planSourceUpdate(existing, rule);
    // Never stop a rule that detects, unless whoever accepted this was told so.
    if (switchOff && !(target.reviewed && turnsOff(change))) return { kept: support.problems.map((p) => p.message).join('; '), support, stopped: [] };
    await write({
      ...definitionColumns(rule, change.sigmaId, yaml, support),
      eval_error_count: 0,
      eval_error_message: null,
      eval_error_at: null,
      ...(quiet ? { quiet_until: new Date(Date.now() + UPGRADE_QUIET_MS), support_notice: 'quiet' } : {}),
      ...(startsIgnoring ? { support_notice: 'ignores_count' } : {}),
      updated_at: new Date(),
    });
    await recordVersion(trx, {
      organizationId, ruleId, yaml, origin: 'synced', sourceCommit: target.commit, userId: target.userId,
      previous: { yaml: yamlOf(existing), updatedAt: existing.updated_at },
    });
    const stopped = switchOff ? await switchOffWithin(trx, ruleId, { organizationId, userId: target.userId }) : [];
    return { kept: null, support, stopped };
  });
  if (!outcome) return null;
  if ('held' in outcome) return { held: outcome.held! };
  if (outcome.kept !== null) return { kept: outcome.kept };
  await closeStoppedAlerts(outcome.stopped);
  if (change.message && !target.reviewed) {
    entries.push({ status: 'warning', rule: change.path, title: change.title, sigmaRuleId: ruleId, message: change.message });
  }
  if (!outcome.support) return 'updated';

  noteUnsupported(change, ruleId, outcome.support, entries);
  const { failing, total } = await trySamples(ruleId, organizationId, { run: samples });
  if (failing > 0) {
    entries.push({
      status: 'warning', rule: change.path, title: change.title, sigmaRuleId: ruleId,
      message: `${failing} of ${total} sample logs no longer behave as expected`,
    });
  }
  return 'updated';
}

/** A value the database refuses (data, constraint, limit), not a database that does not answer. */
function isAboutTheRule(error: unknown): boolean {
  if (error instanceof UnusableRule) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^(22|23|54)[0-9A-Z]{3}$/.test(code);
}
