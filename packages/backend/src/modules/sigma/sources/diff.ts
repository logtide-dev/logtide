/**
 * What a synchronization changes, worked out before anything is written. Pure.
 *
 * A rule is the same rule when its file and its place in the file are the
 * same; the Sigma id recognizes one whose file has moved. What cannot be read
 * is never a removal: its rule stays as it is.
 */

import type { InvalidRule, SourceRule, SourceRules } from './rule-files.js';

export interface StoredRule {
  id: string;
  title: string;
  sigmaId: string | null;
  path: string;
  /** Negative once the source has dropped the rule, or while it changes place. */
  position: number;
  /** textHash of the text the source last gave. */
  hash: string;
  yaml: string;
  /** The source had already dropped it. */
  removed: boolean;
  /** It runs: a removal switches it off. */
  running: boolean;
  /** Taken from the source after what we are reading was published. */
  newerThanSource?: boolean;
}

export type SourceChangeKind = 'added' | 'changed' | 'moved' | 'removed' | 'invalid';

export interface SourceChange {
  kind: SourceChangeKind;
  path: string;
  previousPath: string | null;
  position: number;
  sigmaId: string | null;
  title: string | null;
  /** The rule of the organization it is about; null for a new one. */
  ruleId: string | null;
  beforeYaml: string | null;
  afterYaml: string | null;
  message: string | null;
}

export interface DiffOptions {
  /** False when only the rules already taken from the source follow it (SigmaHQ). */
  addNew: boolean;
  /** Titles of the organization's rules from other sources, by Sigma id. */
  elsewhere?: Map<string, string>;
}

export interface SourceDiff {
  changes: SourceChange[];
  /** Rules found as they were. */
  unchanged: string[];
  /** Rules that would stop running because the source no longer has them. */
  stopping: number;
}

/** Fewer removals than this are applied without asking. */
const FEW_REMOVALS = 5;
/** So is a share of the rules of the source up to this. */
const SMALL_SHARE = 0.2;

export function diffSource(stored: StoredRule[], source: SourceRules, options: DiffOptions): SourceDiff {
  const { addNew, elsewhere = new Map() } = options;
  const pairs = matchRules(stored, source.rules);
  const matched = new Set([...pairs.values()].map((rule) => rule.id));

  const changes: SourceChange[] = [];
  const unchanged: string[] = [];
  const idCount = new Map<string, number>();
  for (const { sigmaId } of source.rules) {
    if (sigmaId) idCount.set(sigmaId, (idCount.get(sigmaId) ?? 0) + 1);
  }

  for (const next of source.rules) {
    const before = pairs.get(next);
    if (!before) {
      if (!addNew) continue;
      changes.push({
        ...base(next), kind: 'added', previousPath: null, ruleId: null, beforeYaml: null, afterYaml: next.yaml,
        message: duplicateNote(next.sigmaId, idCount, elsewhere),
      });
      continue;
    }
    if (before.newerThanSource) continue;
    const moved = before.path !== next.path;
    const changed = before.hash !== next.hash;
    if (before.removed) {
      changes.push({
        ...base(next), kind: 'added', previousPath: moved ? before.path : null, ruleId: before.id,
        beforeYaml: before.yaml, afterYaml: next.yaml,
        message: 'It is back in the source. It kept its settings and stays off until someone turns it on.',
      });
    } else if (changed || moved || before.position !== next.position) {
      changes.push({
        ...base(next), kind: changed ? 'changed' : 'moved', previousPath: moved ? before.path : null, ruleId: before.id,
        beforeYaml: changed ? before.yaml : null, afterYaml: changed ? next.yaml : null, message: null,
      });
    } else {
      unchanged.push(before.id);
    }
  }

  // Files that are there but cannot be used keep their rules as they are.
  const unreadable = new Map<string, InvalidRule[]>();
  for (const invalid of source.invalid) {
    unreadable.set(invalid.path, [...(unreadable.get(invalid.path) ?? []), invalid]);
  }
  const otherFiles = new Set(source.otherFiles);
  const present = new Set(source.rules.map((rule) => `${rule.path}\0${rule.sigmaId ?? ''}`));
  const left = stored.filter((rule) => !matched.has(rule.id));
  const keptBy = new Map<InvalidRule, StoredRule>();
  let stopping = 0;
  for (const rule of left) {
    if (rule.removed || rule.newerThanSource) continue;
    // Taken twice, by two requests at once in earlier versions: not a removal.
    if (rule.sigmaId && present.has(`${rule.path}\0${rule.sigmaId}`)) continue;
    const reasons = unreadable.get(rule.path);
    if (reasons) {
      const own = reasons.find((r) => (r.position === null || r.position === rule.position) && !keptBy.has(r));
      if (own) keptBy.set(own, rule);
      continue;
    }
    if (otherFiles.has(rule.path)) {
      changes.push({
        ...ofStored(rule), kind: 'invalid', beforeYaml: null, afterYaml: null,
        message: 'The file no longer holds a Sigma rule. The rule stays as it was.',
      });
      continue;
    }
    if (rule.running) stopping++;
    changes.push({ ...ofStored(rule), kind: 'removed', beforeYaml: rule.yaml, afterYaml: null, message: null });
  }

  for (const invalid of source.invalid) {
    const kept = keptBy.get(invalid);
    if (!addNew && !kept) continue;
    changes.push({
      kind: 'invalid', path: invalid.path, previousPath: null, position: invalid.position ?? 0,
      sigmaId: invalid.sigmaId, title: invalid.title ?? kept?.title ?? null, ruleId: kept?.id ?? null,
      beforeYaml: null, afterYaml: null,
      message: kept ? `${invalid.message}. The rule stays as it was.` : invalid.message,
    });
  }
  return { changes, unchanged, stopping };
}

/**
 * Removing many rules at once is what an emptied folder, a wrong branch or a
 * rewritten history looks like: someone has to confirm it.
 */
export function needsConfirmation(diff: SourceDiff, stored: StoredRule[]): boolean {
  const present = stored.filter((rule) => !rule.removed).length;
  const removed = diff.changes.filter((change) => change.kind === 'removed').length;
  if (removed === 0) return false;
  if (removed === present) return true;
  return removed >= FEW_REMOVALS && removed > present * SMALL_SHARE;
}

function matchRules(stored: StoredRule[], rules: SourceRule[]): Map<SourceRule, StoredRule> {
  const pairs = new Map<SourceRule, StoredRule>();
  const taken = new Set<string>();
  const pair = (next: SourceRule, rule: StoredRule | undefined) => {
    if (!rule || taken.has(rule.id) || pairs.has(next)) return;
    pairs.set(next, rule);
    taken.add(rule.id);
  };
  const index = (keyOf: (rule: StoredRule) => string | null) => {
    const found = new Map<string, StoredRule[]>();
    for (const rule of stored) {
      const key = keyOf(rule);
      if (key !== null && !taken.has(rule.id)) found.set(key, [...(found.get(key) ?? []), rule]);
    }
    return found;
  };
  const exact = (path: string, id: string | null) => (id ? `${path}\0${id}` : null);

  // The same file with the same id, wherever the rule is in the file now.
  const byPathAndId = index((r) => exact(r.path, r.sigmaId));
  for (const next of rules) {
    const key = exact(next.path, next.sigmaId);
    if (key) pair(next, byPathAndId.get(key)?.find((r) => !taken.has(r.id)));
  }
  // The same id in another file, when it can only mean one rule.
  const byId = index((r) => r.sigmaId);
  const waiting = new Map<string, SourceRule[]>();
  for (const next of rules) {
    if (next.sigmaId && !pairs.has(next)) waiting.set(next.sigmaId, [...(waiting.get(next.sigmaId) ?? []), next]);
  }
  for (const [id, candidates] of waiting) {
    const known = byId.get(id) ?? [];
    if (known.length === 1 && candidates.length === 1) pair(candidates[0], known[0]);
  }
  // The same place: the id was added, dropped or replaced.
  const byPlace = index((r) => `${r.path}\0${r.position}`);
  for (const next of rules) pair(next, byPlace.get(`${next.path}\0${next.position}`)?.[0]);
  // A file that comes back: the rule it held has given up its place.
  const byPath = index((r) => (r.position < 0 ? r.path : null));
  for (const next of rules) {
    const known = byPath.get(next.path) ?? [];
    if (known.length === 1 && next.position === 0) pair(next, known[0]);
  }
  return pairs;
}

const base = (next: SourceRule) => ({
  path: next.path, position: next.position, sigmaId: next.sigmaId, title: next.title,
});

const ofStored = (rule: StoredRule) => ({
  path: rule.path, previousPath: null, position: rule.position, sigmaId: rule.sigmaId, title: rule.title, ruleId: rule.id,
});

function duplicateNote(id: string | null, inSource: Map<string, number>, elsewhere: Map<string, string>): string | null {
  if (!id) return null;
  const other = elsewhere.get(id);
  if (other) return `Another source already has a rule with this id: "${other}". Both are kept, so the same log may be detected twice.`;
  if ((inSource.get(id) ?? 0) > 1) return 'The source has more than one rule with this id. All of them are kept.';
  return null;
}
