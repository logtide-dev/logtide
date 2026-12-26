import { SigmaParser } from '@logtide/sigma-engine/internals';
import { planSourceUpdate } from '../support-state.js';
import type { WhyItWouldStop } from './diff.js';

/** The answer of the support check, without the database: it also runs in the thread that read the source. */
export const whyItWouldStop: WhyItWouldStop = (stored, next) => {
  const { rule } = SigmaParser.parse(next.yaml);
  if (!rule) return 'it can no longer be read';
  const plan = planSourceUpdate(
    {
      logsource: rule.logsource, detection: rule.detection, state: stored.state,
      support_version: null, support_problems: null, conversion_status: null, ...stored.check,
    },
    rule
  );
  return plan.switchOff ? plan.support.problems.map((p) => p.message).join('; ') : null;
};
