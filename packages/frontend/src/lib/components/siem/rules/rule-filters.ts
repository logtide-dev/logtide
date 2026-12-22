export interface RuleFilterValue {
  q: string;
  severity: string[];
  tactic: string[];
  source: string[];
  /** Draft, test, production, off. */
  state: string[];
  /** "Can it match" states. */
  readiness: string[];
  /** Project id, or '' for all. */
  project: string;
  /** Only rules in a quiet period. */
  quiet: boolean;
  /** Only rules that never found anything. */
  neverFired: boolean;
}

export const EMPTY_RULE_FILTERS: RuleFilterValue = {
  q: '',
  severity: [],
  tactic: [],
  source: [],
  state: [],
  readiness: [],
  project: '',
  quiet: false,
  neverFired: false,
};
