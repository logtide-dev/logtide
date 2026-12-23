import { goto } from '$app/navigation';
import { sigmaTestingAPI } from '$lib/api/sigma-testing';
import { sigmaTuningAPI } from '$lib/api/sigma-tuning';
import { toastStore } from '$lib/stores/toast';
import { trialError } from './trial-error';

/** Keeps a log LogTide already has, stored masked, as a sample of the rule. True when it went through. */
export async function saveSample(
  ruleId: string,
  organizationId: string,
  log: { logId: string; projectId: string },
  shouldMatch: boolean,
): Promise<boolean> {
  try {
    await sigmaTestingAPI.addSample(ruleId, organizationId, { ...log, shouldMatch });
    toastStore.success(`Saved as a sample the rule must ${shouldMatch ? '' : 'not '}match`);
    return true;
  } catch (e) {
    toastStore.error(trialError(e, 'Could not save the sample log'));
    return false;
  }
}

/** Copies a rule into a custom one, and opens the copy. */
export async function duplicateRule(ruleId: string, organizationId: string): Promise<void> {
  try {
    const res = await sigmaTuningAPI.duplicate(ruleId, organizationId);
    toastStore.success('Custom copy created, switched off until you enable it');
    await goto(`/dashboard/security/rules/${res.rule.id}`);
  } catch (e) {
    toastStore.error(e instanceof Error ? e.message : 'Could not copy the rule');
  }
}
