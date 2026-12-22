/**
 * What a synchronization changes, worked out before anything is written. Pure,
 * and for repositories it runs in the thread that read them.
 *
 * A rule is recognized by its file and its Sigma id, then by its id alone when
 * the file has moved, then by its text or its title in the same file. Its place
 * in the file says who it is only when the file holds as many rules as before.
 * When in doubt it is a new rule: nobody's state goes to a rule it was not
 * given to. What cannot be read is never a removal.
 */

import type { SigmaRuleState } from '@logtide/shared';
import type { SupportResult } from '../support-check.js';
import type { InvalidRule, SourceRule, SourceRules } from './rule-files.js';

export interface StoredRule {
  id: string;
  title: string;
  sigmaId: string | null;
  path: string;
  /** Negative when it has no place in the file. */
  position: number;
  /** textHash of the text the source last gave. */
  hash: string;
  state: SigmaRuleState;
  /** The source had already dropped it. */
  removed: boolean;
  /** Taken from the source after what we are reading was published. */
  newerThanSource?: boolean;
  /** What the support check knows of it, for whyItWouldStop. */
  check?: {
    support_version: number | null;
    support_problems: SupportResult['problems'] | null;
    conversion_status: string | null;
    sigmahq_path: string | null;
    repository_id: string | null;
  };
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
  /** Filled in where the stored rules are read, which is not here. */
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
  /** Someone has to accept it, whatever the source is set to. */
  needsConfirmation: boolean;
  /** Bytes of the detections of the source, written out. */
  bytes: number;
}

/** Why the engine could no longer run a rule that runs now, null when it could. */
export type WhyItWouldStop = (stored: StoredRule, next: SourceRule) => string | null;

/** Fewer removals than this, of rules that are not in production, are applied without asking. */
const FEW_REMOVALS = 5;
/** So is a share of the rules of the source up to this. */
const SMALL_SHARE = 0.2;

export function goesOnAsItWas(reason: string): string {
  return `The engine cannot run its new text: ${reason}. The rule goes on with the text it had.`;
}
/** A change that left a running rule with the text it had. */
export function isKept(change: Pick<SourceChange, 'ruleId' | 'message'>): boolean {
  return change.ruleId !== null && !!change.message?.endsWith('goes on with the text it had.');
}

const isRunning = (state: SigmaRuleState) => state === 'test' || state === 'production';

export function diffSource(
  stored: StoredRule[],
  source: SourceRules,
  options: DiffOptions,
  whyItWouldStop: WhyItWouldStop = () => null
): SourceDiff {
  const { addNew, elsewhere = new Map() } = options;
  const unreadable = new Set(source.unreadable);
  const pairs = matchRules(stored, source.rules, unreadable);
  const matched = new Set([...pairs.values()].map((rule) => rule.id));

  const changes: SourceChange[] = [];
  const unchanged: string[] = [];
  const idCount = new Map<string, number>();
  let bytes = 0;
  for (const { sigmaId, bytes: own } of source.rules) {
    bytes += own;
    if (sigmaId) idCount.set(sigmaId, (idCount.get(sigmaId) ?? 0) + 1);
  }

  for (const next of source.rules) {
    const before = pairs.get(next);
    if (!before) {
      if (!addNew) continue;
      changes.push({
        ...base(next), kind: 'added', previousPath: null, ruleId: null, afterYaml: next.yaml,
        message: duplicateNote(next.sigmaId, idCount, elsewhere),
      });
      continue;
    }
    if (before.newerThanSource) continue;
    const previousPath = before.path !== next.path ? before.path : null;
    const placed = previousPath === null && before.position === next.position;
    if (before.removed) {
      changes.push({
        ...base(next), kind: 'added', previousPath, ruleId: before.id, afterYaml: next.yaml,
        message: 'It is back in the source. It kept its settings and stays off until someone turns it on.',
      });
    } else if (before.hash !== next.hash) {
      const reason = isRunning(before.state) ? whyItWouldStop(before, next) : null;
      if (reason) {
        changes.push({
          ...base(next), kind: placed ? 'invalid' : 'moved', title: before.title, previousPath, ruleId: before.id,
          afterYaml: null, message: goesOnAsItWas(reason),
        });
      } else {
        changes.push({ ...base(next), kind: 'changed', previousPath, ruleId: before.id, afterYaml: next.yaml, message: null });
      }
    } else if (!placed) {
      changes.push({ ...base(next), kind: 'moved', previousPath, ruleId: before.id, afterYaml: null, message: null });
    } else {
      unchanged.push(before.id);
    }
  }

  const invalidOf = new Map<string, InvalidRule[]>();
  for (const invalid of source.invalid) {
    const known = invalidOf.get(invalid.path);
    if (known) known.push(invalid);
    else invalidOf.set(invalid.path, [invalid]);
  }
  const otherFiles = new Set(source.otherFiles);
  const present = new Set(source.rules.map((rule) => `${rule.path}\0${rule.sigmaId ?? ''}`));
  const keptBy = new Map<InvalidRule, StoredRule>();
  let removed = 0;
  let fromProduction = 0;
  for (const rule of stored) {
    if (matched.has(rule.id) || rule.removed || rule.newerThanSource) continue;
    // Taken twice, by two requests at once in earlier versions: not a removal.
    if (rule.sigmaId && present.has(`${rule.path}\0${rule.sigmaId}`)) continue;
    if (unreadable.has(rule.path)) {
      // The file is there and something in it cannot be used: its rules stay.
      const own = invalidOf.get(rule.path)?.find((r) => (r.position === null || r.position === rule.position) && !keptBy.has(r));
      if (own) keptBy.set(own, rule);
      continue;
    }
    if (otherFiles.has(rule.path)) {
      changes.push({
        ...ofStored(rule), kind: 'invalid', message: 'The file no longer holds a Sigma rule. The rule stays as it was.',
      });
      continue;
    }
    removed++;
    if (rule.state === 'production') fromProduction++;
    changes.push({ ...ofStored(rule), kind: 'removed', message: null });
  }

  let more = source.invalidMore;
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
  if (!addNew) more = 0;
  if (more > 0) {
    changes.push({
      kind: 'invalid', path: `and ${more} more`, previousPath: null, position: 0, sigmaId: null, title: null, ruleId: null,
      beforeYaml: null, afterYaml: null,
      message: `${more} more files or rules cannot be used. Correct the ones listed to see the others.`,
    });
  }
  return { changes, unchanged, needsConfirmation: asks(removed, fromProduction, stored), bytes };
}

/**
 * A rule in production never stops without someone agreeing, and removing many
 * at once is what an emptied folder, a wrong branch or a rewritten history
 * looks like.
 */
function asks(removed: number, fromProduction: number, stored: StoredRule[]): boolean {
  if (removed === 0) return false;
  if (fromProduction > 0) return true;
  const present = stored.filter((rule) => !rule.removed).length;
  return removed === present || (removed >= FEW_REMOVALS && removed > present * SMALL_SHARE);
}

function matchRules(stored: StoredRule[], rules: SourceRule[], unreadable: Set<string>): Map<SourceRule, StoredRule> {
  const pairs = new Map<SourceRule, StoredRule>();
  const taken = new Set<string>();

  /** Pairs what is left by a key that only one rule has on each side. */
  const pairBy = (
    ofStoredRule: (rule: StoredRule) => string | null,
    ofSourceRule: (rule: SourceRule) => string | null,
    allowed: (rule: StoredRule, next: SourceRule) => boolean = () => true
  ) => {
    const known = group(stored.filter((rule) => !taken.has(rule.id)), ofStoredRule);
    const wanted = group(rules.filter((rule) => !pairs.has(rule)), ofSourceRule);
    for (const [key, next] of wanted) {
      const rule = known.get(key);
      if (next.length !== 1 || rule?.length !== 1 || !allowed(rule[0], next[0])) continue;
      pairs.set(next[0], rule[0]);
      taken.add(rule[0].id);
    }
  };
  /** The same for keys several rules may share: in order, as long as there are some. */
  const pairInOrder = (ofStoredRule: (rule: StoredRule) => string | null, ofSourceRule: (rule: SourceRule) => string | null) => {
    const known = group(stored.filter((rule) => !taken.has(rule.id)), ofStoredRule);
    for (const next of rules) {
      if (pairs.has(next)) continue;
      const key = ofSourceRule(next);
      const rule = key === null ? undefined : known.get(key)?.shift();
      if (!rule) continue;
      pairs.set(next, rule);
      taken.add(rule.id);
    }
  };

  const inFile = (path: string, what: string | null) => (what === null ? null : `${path}\0${what}`);
  pairInOrder((r) => inFile(r.path, r.sigmaId), (r) => inFile(r.path, r.sigmaId));
  pairBy((r) => r.sigmaId, (r) => r.sigmaId);
  // The same text, copied or not, is the same rule: any of the copies will do.
  pairInOrder((r) => inFile(r.path, r.hash), (r) => inFile(r.path, r.hash));
  pairBy((r) => inFile(r.path, r.title), (r) => inFile(r.path, r.title));
  pairBy((r) => r.hash, (r) => r.hash);

  // By place, where nothing was added or taken out.
  const before = count(stored.filter((rule) => !rule.removed).map((rule) => rule.path));
  const now = count(rules.map((rule) => rule.path));
  pairBy(
    (r) => (r.removed || r.position < 0 ? null : inFile(r.path, String(r.position))),
    (r) => inFile(r.path, String(r.position)),
    (rule, next) =>
      before.get(rule.path) === now.get(next.path) && !unreadable.has(next.path) &&
      // Another id and another title: another rule.
      !(rule.sigmaId && next.sigmaId && rule.title !== next.title)
  );
  return pairs;
}

function group<T>(items: T[], keyOf: (item: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === null) continue;
    const known = groups.get(key);
    if (known) known.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function count(keys: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}

const base = (next: SourceRule) => ({
  path: next.path, position: next.position, sigmaId: next.sigmaId, title: next.title, beforeYaml: null,
});

const ofStored = (rule: StoredRule) => ({
  path: rule.path, previousPath: null, position: Math.max(rule.position, 0), sigmaId: rule.sigmaId, title: rule.title,
  ruleId: rule.id, beforeYaml: null, afterYaml: null,
});

function duplicateNote(id: string | null, inSource: Map<string, number>, elsewhere: Map<string, string>): string | null {
  if (!id) return null;
  const other = elsewhere.get(id);
  if (other) return `Another source already has a rule with this id: "${other}". Both are kept, so the same log may be detected twice.`;
  if ((inSource.get(id) ?? 0) > 1) return 'The source has more than one rule with this id. All of them are kept.';
  return null;
}
