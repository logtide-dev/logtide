import { hooks, HookRejectionError } from '../../hooks/index.js';
import type { AlertType } from '../../database/types.js';

/**
 * Lifecycle hook (#216) before a rule is evaluated: a rejection (or a broken
 * hook) skips this rule only, a hook never ends the whole pass.
 */
export async function hookAllowsEvaluation(rule: {
  id: string;
  organization_id: string;
  alert_type: AlertType;
}): Promise<boolean> {
  if (!hooks.hasHandlers('beforeAlertEvaluation')) return true;
  try {
    await hooks.run('beforeAlertEvaluation', {
      organizationId: rule.organization_id,
      ruleId: rule.id,
      ruleType: rule.alert_type,
    });
    return true;
  } catch (err) {
    if (err instanceof HookRejectionError) {
      console.log(`[Alerts] Rule ${rule.id} skipped by hook: ${err.code}`);
    } else {
      console.error(`[Alerts] Rule ${rule.id} skipped, hook failed:`, err);
    }
    return false;
  }
}
