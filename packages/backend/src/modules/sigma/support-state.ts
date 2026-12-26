import type { SigmaRuleState } from '@logtide/shared';
import { checkRuleSupport, SUPPORT_VERSION, type SupportResult } from '@logtide/sigma-engine/internals';
import { ignoresCount, isStale, planRuleUpgrade, type StoredRuleRow } from './rule-upgrade.js';
import { isRunning } from './types.js';
import type { ParsedSigmaRule } from './types.js';

type CheckedRow = StoredRuleRow & {
  support_problems?: SupportResult['problems'] | null;
};

/** Support of a stored rule, as the upgrade pass would see it if it has not yet. */
export function storedRuleSupport(row: CheckedRow): SupportResult {
  if (isStale(row)) return planRuleUpgrade(row).support;
  // Kept running by the upgrade although not supported: that stays on the rule.
  if (ignoresCount(row.support_problems)) return { supported: false, problems: row.support_problems! };
  return checkRuleSupport({
    logsource: row.logsource,
    detection: row.detection,
  } as ParsedSigmaRule);
}

/** Whether a rule with this result may be switched on and evaluated. */
export function canRun(support: SupportResult): boolean {
  return support.supported || ignoresCount(support.problems);
}

export interface SourceUpdatePlan {
  support: SupportResult;
  /** It runs and the engine cannot evaluate the new text. */
  switchOff: boolean;
  /** It changes engine with this update and may answer differently. */
  quiet: boolean;
  /** The upgrade had not seen it yet: from now on its count is not applied. */
  startsIgnoring: boolean;
}

/**
 * What a new text from the source (SigmaHQ or a repository) means for a rule
 * the organization has. A rule the upgrade pass has not seen changes engine
 * here instead, and one kept running with its count ignored stays that way.
 */
export function planSourceUpdate(
  existing: CheckedRow & { state: SigmaRuleState },
  rule: Pick<ParsedSigmaRule, 'logsource' | 'detection'>
): SourceUpdatePlan {
  const neverChecked = existing.support_version === null || existing.support_version === undefined;
  const counting = ignoresCount(existing.support_problems);
  const stale = isStale(existing);
  const plan =
    stale || counting
      ? planRuleUpgrade({
          logsource: rule.logsource,
          detection: rule.detection,
          sigmahq_path: existing.sigmahq_path,
          repository_id: existing.repository_id,
          conversion_status: counting ? 'partial' : existing.conversion_status,
          support_version: neverChecked || counting ? null : existing.support_version,
        })
      : null;
  const support = plan?.support ?? checkRuleSupport(rule as ParsedSigmaRule);
  const running = isRunning(existing.state);
  const switchOff = running && !canRun(support);
  return {
    support,
    switchOff,
    quiet: running && stale && !switchOff && !!plan?.quiet,
    startsIgnoring: running && neverChecked && !!plan?.ignoresCount,
  };
}

/** The columns that record the result of the support check on a rule. */
export function supportColumns(support: SupportResult) {
  return {
    support_version: SUPPORT_VERSION,
    support_problems: support.supported ? null : JSON.stringify(support.problems),
    conversion_status: support.supported ? 'success' : canRun(support) ? 'partial' : 'failed',
  };
}

export function unsupportedNotes(support: SupportResult): string {
  return `Not supported: ${support.problems.map((p) => p.message).join('; ')}`;
}

/** Thrown when someone tries to switch on a rule the engine cannot evaluate. */
export class SigmaRuleUnsupportedError extends Error {
  readonly statusCode = 409;

  constructor(readonly problems: SupportResult['problems']) {
    super(`This rule is not supported and cannot be enabled: ${problems.map((p) => p.message).join('; ')}`);
    this.name = 'SigmaRuleUnsupportedError';
  }
}
