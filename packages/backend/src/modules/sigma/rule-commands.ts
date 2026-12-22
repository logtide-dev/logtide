import { SigmaService } from './service.js';
import { setRuleState, stateForEnabled } from './rule-state.js';
import { SigmaRuleUnsupportedError } from './support-state.js';
import type { SigmaRuleState } from '@logtide/shared';
import type { SigmaRuleRecord } from './types.js';

const sigmaService = new SigmaService();

/**
 * Moves one rule to a state. Starting a rule that does not run counts against
 * `sigma.max_active_rules` (CapabilityError when the limit is reached, nothing
 * written). Throws SigmaRuleUnsupportedError when the engine cannot run the
 * rule. Returns null when it is not in the organization. Shared by the REST
 * route and the MCP tools.
 */
export async function setSigmaRuleStateChecked(
  id: string,
  organizationId: string,
  state: SigmaRuleState,
  userId: string | null = null,
): Promise<{ rule: SigmaRuleRecord; from: SigmaRuleState } | null> {
  const result = await setRuleState([id], state, { organizationId, userId });
  if (result.unsupported.length > 0) throw new SigmaRuleUnsupportedError(result.unsupported[0].problems);
  const rule = await sigmaService.getSigmaRuleById(id, organizationId);
  return rule && { rule, from: result.changed[0]?.from ?? state };
}

/** What writing `enabled` means: true is production, false is off. */
export async function setSigmaRuleEnabledChecked(
  id: string,
  organizationId: string,
  enabled: boolean,
  userId: string | null = null,
): Promise<SigmaRuleRecord | null> {
  return (await setSigmaRuleStateChecked(id, organizationId, stateForEnabled(enabled), userId))?.rule ?? null;
}
