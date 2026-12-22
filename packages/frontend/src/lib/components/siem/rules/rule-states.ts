import type { SigmaRuleListItem, SigmaRuleState } from '@logtide/shared';
import { cannotRun } from './readiness';

export const RULE_STATE_OPTIONS: Array<{ value: SigmaRuleState; label: string; hint: string }> = [
  { value: 'production', label: 'Production', hint: 'Runs, opens incidents and alerts people' },
  { value: 'test', label: 'Test', hint: 'Runs and records what it finds, alerts nobody' },
  { value: 'draft', label: 'Draft', hint: 'Does not run yet' },
  { value: 'off', label: 'Off', hint: 'Does not run' },
];

/** What the menu of a rule calls the move to a state. */
export const MOVE_LABEL: Record<SigmaRuleState, string> = {
  production: 'Move to production',
  test: 'Move to test',
  draft: 'Make it a draft',
  off: 'Turn off',
};

export const stateLabel = (state: SigmaRuleState) =>
  RULE_STATE_OPTIONS.find((o) => o.value === state)?.label ?? state;

/** The states a rule can go to: one the engine cannot run stays a draft or off. */
export function statesFor(rule: Pick<SigmaRuleListItem, 'supported' | 'state'>) {
  const runs = !cannotRun(rule);
  return RULE_STATE_OPTIONS.filter((o) => runs || o.value === 'draft' || o.value === 'off' || o.value === rule.state);
}

/** Rules a move really changes, by the state each one goes back to. */
export function undoGroups(
  rules: ReadonlyArray<Pick<SigmaRuleListItem, 'id' | 'state' | 'supported'>>,
  to: SigmaRuleState,
): Array<{ state: SigmaRuleState; ids: string[] }> {
  const groups = new Map<SigmaRuleState, string[]>();
  for (const rule of rules) {
    if (rule.state === to) continue;
    if ((to === 'production' || to === 'test') && cannotRun(rule)) continue;
    groups.set(rule.state, [...(groups.get(rule.state) ?? []), rule.id]);
  }
  return [...groups].map(([state, ids]) => ({ state, ids }));
}
