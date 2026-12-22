import { checkRuleSupport, SUPPORT_VERSION, type SupportResult } from './support-check.js';
import { ignoresCount, isStale, planRuleUpgrade, type StoredRuleRow } from './rule-upgrade.js';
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
