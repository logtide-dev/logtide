import type { SigmaSupportProblem } from '@logtide/shared';

/** A count in the condition, or a time window: what an alert with a threshold does. */
export const asksForCount = (problems: ReadonlyArray<Pick<SigmaSupportProblem, 'code'>>) =>
  problems.some((p) => p.code === 'aggregation' || p.code === 'timeframe');
