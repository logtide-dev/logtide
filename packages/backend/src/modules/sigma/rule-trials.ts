/**
 * Everything that runs a rule because somebody asked, not because a log came
 * in: previews and sample logs. One line for all of it, and a thread apart.
 */

import { Refused } from './refused.js';
import { runInRuleThread } from './rule-thread.js';
import type { RuleTaskInput, RuleTaskKind, RuleTaskOutput } from './rule-tasks.js';
import { NoTurn, Turns, type TurnLimits } from './turns.js';

export const TRIAL_LIMITS: TurnLimits = { places: 2, waitMs: 20_000, waitingEach: 5, allowanceMs: 30_000 };

const turns = new Turns(TRIAL_LIMITS);

/** A second one of these is refused, not kept waiting: the first may take half a minute. */
const PREVIEWS: readonly RuleTaskKind[] = ['preview', 'mapping'];

function refusalFor(error: NoTurn, preview: boolean): Refused {
  if (error.reason === 'busy') return new Refused(429, { error: 'Other previews are running, try again in a moment' });
  if (error.reason === 'used') {
    const seconds = Math.ceil(error.retryInMs / 1000);
    return new Refused(429, {
      error: `This organization used its time for previews and sample logs. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`,
    });
  }
  return new Refused(429, {
    error: preview
      ? 'A preview is already running for this organization'
      : 'Other sample logs of this organization are being tried, try again in a moment',
  });
}

/** Throws Refused, also when there is no turn. `must`: see TurnOptions. */
export async function tryRule<K extends RuleTaskKind>(
  organizationId: string,
  kind: K,
  input: RuleTaskInput<K>,
  options: { must?: boolean } = {}
): Promise<RuleTaskOutput<K>> {
  const preview = PREVIEWS.includes(kind);
  try {
    return await turns.run(organizationId, () => runInRuleThread(kind, input), { ...options, ...(preview && { alone: kind }) });
  } catch (error) {
    throw error instanceof NoTurn ? refusalFor(error, preview) : error;
  }
}
