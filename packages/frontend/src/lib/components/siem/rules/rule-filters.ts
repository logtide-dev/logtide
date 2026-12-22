export interface RuleFilterValue {
  q: string;
  severity: string[];
  tactic: string[];
  source: string[];
  enabled: 'all' | 'true' | 'false';
  /** "Can it match" states. */
  readiness: string[];
  /** Project id, or '' for all. */
  project: string;
}

export const EMPTY_RULE_FILTERS: RuleFilterValue = {
  q: '',
  severity: [],
  tactic: [],
  source: [],
  enabled: 'all',
  readiness: [],
  project: '',
};
