import { hooks, HookRejectionError } from '../../hooks/index.js';
import type { AlertType } from '../../database/types.js';

const HOOK_LIMIT_MS = 10_000;

async function inTime(answer: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`beforeAlertEvaluation did not answer in ${HOOK_LIMIT_MS} ms`)), HOOK_LIMIT_MS);
  });
  try {
    await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lifecycle hook (#216) before a rule is evaluated: a rejection (or a broken
 * hook, or one that does not answer) skips this rule only, a hook never ends or holds up
 * the whole pass.
 */
export async function hookAllowsEvaluation(rule: {
  id: string;
  organization_id: string;
  alert_type: AlertType;
}): Promise<boolean> {
  if (!hooks.hasHandlers('beforeAlertEvaluation')) return true;
  try {
    const answer = hooks.run('beforeAlertEvaluation', {
      organizationId: rule.organization_id,
      ruleId: rule.id,
      ruleType: rule.alert_type,
    });
    await inTime(answer);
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
