import { checkRuleSupport, SUPPORT_VERSION, type SupportResult } from './support-check.js';
import { isStale, planRuleUpgrade, type StoredRuleRow } from './rule-upgrade.js';
import type { ParsedSigmaRule } from './types.js';

/** Support of a stored rule, as the upgrade pass would see it if it has not yet. */
export function storedRuleSupport(row: StoredRuleRow & { support_version?: number | null }): SupportResult {
  if (isStale(row)) return planRuleUpgrade(row).support;
  return checkRuleSupport({
    logsource: row.logsource,
    detection: row.detection,
  } as ParsedSigmaRule);
}

/** The columns that record the result of the support check on a rule. */
export function supportColumns(support: SupportResult) {
  return {
    support_version: SUPPORT_VERSION,
    support_problems: support.supported ? null : JSON.stringify(support.problems),
    conversion_status: support.supported ? 'success' : 'failed',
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
