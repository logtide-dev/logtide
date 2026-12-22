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
import { trySamples } from '../rule-samples.js';
import { assertRoomForRules, setRuleState } from '../rule-state.js';
import { UPGRADE_QUIET_MS } from '../rule-upgrade.js';
import { recordVersion, yamlOf } from '../rule-versions.js';
import { startingState } from '../service.js';
import { checkRuleSupport, type SupportResult } from '../support-check.js';
import { canRun, supportColumns, unsupportedNotes } from '../support-state.js';
import type { SyncEntry } from '../sync-results.js';
import { isRunning, type ParsedSigmaRule } from '../types.js';
import type { SourceChange } from './diff.js';
import { textHash } from './rule-files.js';
import { planSourceUpdate } from './source-update.js';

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
  /** Called now and then; throws when this run is no longer the one in charge. */
  stillInCharge?: () => Promise<void>;
}

export interface AppliedChanges {
  /** What was really written, with the rule each change is about. */
  done: SourceChange[];
  entries: SyncEntry[];
  /** Rules switched off because the source no longer has them. */
  stopped: { id: string; title: string }[];
}

const CHECK_EVERY = 100;

class UnusableRule extends Error {}

export function emptyResult(): AppliedChanges {
  return { done: [], entries: [], stopped: [] };
}

/** Fills `result` as it goes, so that what was done is known even if it throws. */
export async function applyChanges(target: ApplyTarget, changes: SourceChange[], result: AppliedChanges): Promise<void> {
  const { organizationId } = target;
  await leavePlaces(target, changes);

  const added = changes.filter((c) => c.kind === 'added' && !c.ruleId);
  const firstState = await stateForNew(target, added.length);
  let count = 0;

  for (const change of changes) {
    if (count++ % CHECK_EVERY === 0) await target.stillInCharge?.();
    if (change.kind === 'invalid') {
      result.done.push(change);
      result.entries.push({ status: 'error', rule: change.path, title: change.title, sigmaRuleId: change.ruleId, message: change.message ?? '' });
      continue;
    }
    if (change.kind === 'removed') continue;
    try {
      const applied = change.ruleId
        ? await updateRule(target, change, result.entries)
        : change.kind === 'added'
          ? await addRule(target, change, firstState, result.entries)
          : null;
      if (applied) result.done.push({ ...change, ruleId: applied });
    } catch (error) {
      if (!isAboutTheRule(error)) throw error;
      const message = 'The rule could not be saved, so it was left out';
      result.done.push({ ...change, kind: 'invalid', beforeYaml: null, afterYaml: null, message });
      result.entries.push({ status: 'error', rule: change.path, title: change.title, sigmaRuleId: change.ruleId, message });
    }
  }

  const removed = changes.filter((c) => c.kind === 'removed' && c.ruleId);
  if (removed.length > 0) {
    await target.stillInCharge?.();
    const ids = removed.map((c) => c.ruleId!);
    // Off, never deleted: detections, exceptions and versions stay with it.
    const { changed } = await setRuleState(ids, 'off', { organizationId, userId: target.userId });
    await db
      .updateTable('sigma_rules')
      .set({ source_removed_at: new Date() })
      .where('organization_id', '=', organizationId)
      .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
      .execute();
    result.done.push(...removed);
    result.stopped.push(...changed.filter((c) => isRunning(c.from)).map((c) => ({ id: c.id, title: c.title })));
  }
}

/**
 * Rules that move or go away first leave the place they had in their file:
 * another rule may be about to take it, and a place holds one rule.
 */
async function leavePlaces(target: ApplyTarget, changes: SourceChange[]): Promise<void> {
  if (!target.repositoryId) return;
  const ids = changes.filter((c) => c.ruleId && c.kind !== 'invalid').map((c) => c.ruleId!);
  if (ids.length === 0) return;
  await sql`
    UPDATE sigma_rules r
    SET repository_position = places.lowest - places.n
    FROM (
      SELECT id, row_number() OVER (ORDER BY id)::int AS n,
        (SELECT least(0, min(repository_position)) FROM sigma_rules
         WHERE organization_id = ${target.organizationId} AND repository_id = ${target.repositoryId}) AS lowest
      FROM sigma_rules
      WHERE organization_id = ${target.organizationId} AND repository_id = ${target.repositoryId}
        AND id = ANY(${ids}::uuid[])
    ) places
    WHERE r.id = places.id AND r.organization_id = ${target.organizationId}
  `.execute(db);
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
): Promise<string> {
  const { organizationId } = target;
  // Already there when an accepted run starts again after being cut short.
  const there = target.repositoryId ? await ruleAt(target, change) : null;
  if (there) return (await updateRule(target, { ...change, ruleId: there, message: null }, entries)) ?? there;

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
  if (full) {
    entries.push({
      status: 'warning', rule: change.path, title: change.title, sigmaRuleId: id,
      message: 'It was added turned off: the plan has no room for more active rules',
    });
  }
  if (change.message) {
    entries.push({ status: 'warning', rule: change.path, title: change.title, sigmaRuleId: id, message: change.message });
  }
  noteUnsupported(change, id, support, entries);
  return id;
}

async function ruleAt(target: ApplyTarget, change: SourceChange): Promise<string | null> {
  const row = await db
    .selectFrom('sigma_rules')
    .select('id')
    .where('organization_id', '=', target.organizationId)
    .where('repository_id', '=', target.repositoryId)
    .where('repository_path', '=', change.path)
    .where('repository_position', '=', change.position)
    .executeTakeFirst();
  return row?.id ?? null;
}

/** Null when the rule has been deleted meanwhile. */
async function updateRule(target: ApplyTarget, change: SourceChange, entries: SyncEntry[]): Promise<string | null> {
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
    const write = (columns: Record<string, unknown>) =>
      trx
        .updateTable('sigma_rules')
        .set({ ...columns, ...sourceColumns(target, change), source_removed_at: null })
        .where('id', '=', ruleId)
        .where('organization_id', '=', organizationId)
        .execute();
    if (!parsed) {
      await write({});
      return { switchOff: false, support: null };
    }

    const { rule, yaml } = parsed;
    const { support, switchedOff, quiet, startsIgnoring } = planSourceUpdate(
      existing, rule, target.repositoryId ? null : change.path
    );
    await write({
      ...definitionColumns(rule, change.sigmaId, yaml, support),
      eval_error_count: 0,
      eval_error_message: null,
      eval_error_at: null,
      ...(switchedOff ? { support_notice: 'disabled' } : {}),
      ...(quiet ? { quiet_until: new Date(Date.now() + UPGRADE_QUIET_MS), support_notice: 'quiet' } : {}),
      ...(startsIgnoring ? { support_notice: 'ignores_count' } : {}),
      updated_at: new Date(),
    });
    await recordVersion(trx, {
      organizationId, ruleId, yaml, origin: 'synced', sourceCommit: target.commit, userId: target.userId,
      previous: { yaml: yamlOf(existing), updatedAt: existing.updated_at },
    });
    return { switchOff: switchedOff, support };
  });
  if (!outcome) return null;
  if (!outcome.support) return ruleId;

  // The engine already leaves it out: it only loads rules it can run.
  if (outcome.switchOff) await setRuleState([ruleId], 'off', { organizationId, userId: null });
  noteUnsupported(change, ruleId, outcome.support, entries);
  if (change.message) {
    entries.push({ status: 'warning', rule: change.path, title: change.title, sigmaRuleId: ruleId, message: change.message });
  }
  const { failing, total } = await trySamples(ruleId, organizationId);
  if (failing > 0) {
    entries.push({
      status: 'warning', rule: change.path, title: change.title, sigmaRuleId: ruleId,
      message: `${failing} of ${total} sample logs no longer behave as expected`,
    });
  }
  return ruleId;
}

/** A value the database refuses (data, constraint, limit), not a database that does not answer. */
function isAboutTheRule(error: unknown): boolean {
  if (error instanceof UnusableRule) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^(22|23|54)[0-9A-Z]{3}$/.test(code);
}
