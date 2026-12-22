import { ignoresCount, planRuleUpgrade } from '../rule-upgrade.js';
import { checkRuleSupport, type SupportResult } from '../support-check.js';
import { canRun } from '../support-state.js';
import { isRunning, type ParsedSigmaRule } from '../types.js';

type ExistingRule = Pick<Parameters<typeof planRuleUpgrade>[0], 'conversion_status'> & {
  state: Parameters<typeof isRunning>[0];
  support_version: number | null;
  support_problems: SupportResult['problems'] | null;
};

/**
 * What a new text from the source means for a rule the organization has. One
 * the upgrade pass has not seen changes engine here instead, and one kept
 * running with its count ignored stays that way.
 */
export function planSourceUpdate(existing: ExistingRule, rule: ParsedSigmaRule, sigmahqPath: string | null) {
  const unchecked = existing.support_version === null;
  const counting = ignoresCount(existing.support_problems);
  const plan =
    unchecked || counting
      ? planRuleUpgrade({
          logsource: rule.logsource,
          detection: rule.detection,
          sigmahq_path: sigmahqPath,
          conversion_status: counting ? 'partial' : existing.conversion_status,
          support_version: null,
        })
      : null;
  const support = plan?.support ?? checkRuleSupport(rule);
  const running = isRunning(existing.state);
  const switchedOff = running && !canRun(support);
  return {
    support,
    switchedOff,
    quiet: running && unchecked && !switchedOff && !!plan?.quiet,
    startsIgnoring: running && unchecked && !!plan?.ignoresCount,
  };
}
