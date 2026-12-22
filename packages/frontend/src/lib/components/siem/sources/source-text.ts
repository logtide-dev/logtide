import type { SourceRuleState, SourceStatus, SyncChangeKind, SyncRun } from '$lib/api/sigma-sources';

export const RULE_STATES: Array<{ value: SourceRuleState; label: string }> = [
  { value: 'test', label: 'Test: find, but alert nobody' },
  { value: 'production', label: 'Production: find and alert' },
  { value: 'draft', label: 'Draft: do not run yet' },
  { value: 'off', label: 'Off' },
];

export const UPDATE_MODES = [
  { value: 'auto', label: 'Update every night' },
  { value: 'review', label: 'Review changes first' },
];

/** What each kind of change means for the rules, before and after it happens. */
export const CHANGE_KINDS: Record<SyncChangeKind, { label: string; waiting: string; done: string }> = {
  added: { label: 'New', waiting: 'This rule will be added.', done: 'This rule was added.' },
  changed: { label: 'Changed', waiting: 'This rule will be updated. Your own changes to it stay.', done: 'This rule was updated.' },
  moved: { label: 'Moved', waiting: 'The file moved. The rule stays as it is.', done: 'The file moved. The rule stayed.' },
  removed: {
    label: 'Removed',
    waiting: 'The source no longer has this rule. It will be switched off, not deleted.',
    done: 'The source no longer had this rule. It was switched off, not deleted.',
  },
  invalid: { label: 'Unreadable', waiting: 'This file cannot be read, so nothing changes for it.', done: 'This file could not be read.' },
};

const n = (value: number, one: string, many: string) => `${value.toLocaleString('en-US')} ${value === 1 ? one : many}`;

export function countSummary(run: Pick<SyncRun, 'added' | 'changed' | 'removed' | 'invalid'>): string {
  const parts = [
    run.added && `${n(run.added, 'new rule', 'new rules')}`,
    run.changed && `${n(run.changed, 'rule changes', 'rules change')}`,
    run.removed && `${n(run.removed, 'rule is removed', 'rules are removed')}`,
    run.invalid && `${n(run.invalid, 'file cannot be read', 'files cannot be read')}`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : 'No changes';
}

/**
 * Why changes wait. The server holds them when the source is set to review, and
 * also when a sync would switch off many rules (all of them, or 5 and more that
 * are over a fifth of them).
 */
export function whyWaiting(source: Pick<SourceStatus, 'updateMode' | 'rules'>, run: Pick<SyncRun, 'removed'>): string {
  const present = source.rules.total - source.rules.removed;
  const many = run.removed > 0 && (run.removed >= present || (run.removed >= 5 && run.removed > present * 0.2));
  const off = `${n(run.removed, 'rule', 'rules')}`;
  const check =
    'That is what an emptied folder, a wrong branch or a rewritten history looks like, so check the source first.';
  if (source.updateMode === 'review') {
    return many
      ? `Nothing has changed yet: this source waits for you. It would also switch off ${off} of ${present.toLocaleString('en-US')}. ${check}`
      : 'Nothing has changed yet: this source is set to review changes first.';
  }
  return `Nothing has changed yet. This source updates on its own, but this sync would switch off ${off} it no longer finds. ${check}`;
}

/** A commit id cut to what people read; a release tag stays whole. */
export const shortCommit = (commit: string) => (/^[0-9a-f]{40}$/.test(commit) ? commit.slice(0, 8) : commit);
