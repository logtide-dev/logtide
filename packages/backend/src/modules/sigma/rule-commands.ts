import { context } from '@logtide/shared/context';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { SigmaService } from './service.js';

const sigmaService = new SigmaService();

type SigmaRuleRecord = NonNullable<Awaited<ReturnType<SigmaService['toggleSigmaRule']>>>;

/**
 * Enables or disables a Sigma rule. A disabled to enabled transition is
 * checked against `sigma.max_active_rules` under a per-organization lock, so
 * two concurrent enables cannot race past the cap (CapabilityError when the
 * cap is reached, nothing written). Enabling an enabled rule and disabling
 * never count. Returns null when the rule is not in the organization.
 * Shared by the REST route and the MCP tool.
 */
export async function setSigmaRuleEnabledChecked(
  id: string,
  organizationId: string,
  enabled: boolean,
): Promise<SigmaRuleRecord | null> {
  if (enabled) {
    const existing = await sigmaService.getRuleEnabledState(id, organizationId);
    if (!existing) return null;
    if (!existing.enabled) {
      return withLimitLock(organizationId, 'sigma.max_active_rules', async () => {
        await context.runAsSystem('sigma:enable-limit-check', async () => {
          await context.with({ organizationId }, async () => {
            const activeCount = await sigmaService.countActiveRules(organizationId);
            await assertWithinLimit('sigma.max_active_rules', activeCount);
          });
        });
        return sigmaService.toggleSigmaRule(id, organizationId, true);
      });
    }
  }
  return sigmaService.toggleSigmaRule(id, organizationId, enabled);
}
