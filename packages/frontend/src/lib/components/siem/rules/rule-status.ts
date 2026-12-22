import type { SigmaRuleListItem } from '@logtide/shared';
import { cannotRun, ignoresCount } from './readiness';
import { formatDateTime } from '$lib/utils/datetime';

export type RuleStatusTone = 'good' | 'test' | 'warning' | 'bad' | 'idle';

export interface RuleStatusView {
  /** The one thing that matters most about the rule now. */
  label: string;
  tone: RuleStatusTone;
}

type Rule = Pick<SigmaRuleListItem, 'state' | 'supported' | 'readiness' | 'evaluationErrors' | 'quietUntil'>;

export const isQuiet = (rule: Pick<SigmaRuleListItem, 'quietUntil'>, now = Date.now()) =>
  !!rule.quietUntil && new Date(rule.quietUntil).getTime() > now;

/** What stops the rule comes before what it is set to, and a rule that is off needs no warning. */
export function ruleStatus(rule: Rule, now = Date.now()): RuleStatusView {
  if (cannotRun(rule)) return { label: 'Cannot run: not supported', tone: 'bad' };
  if (rule.state === 'off') return { label: 'Off', tone: 'idle' };
  if (rule.state === 'draft') return { label: 'Draft', tone: 'idle' };

  const test = rule.state === 'test';
  if (rule.readiness?.state === 'missing_fields') return { label: 'Cannot match: missing fields', tone: 'warning' };
  if (rule.readiness?.state === 'no_logs') return { label: 'Cannot match: no such logs', tone: 'warning' };
  const doing = test ? 'In test' : 'Running';
  if (rule.evaluationErrors > 0) return { label: `${doing}, some logs not checked`, tone: 'warning' };
  if (ignoresCount(rule)) return { label: `${doing}, fires on every match`, tone: 'warning' };
  if (test) return { label: 'In test', tone: 'test' };
  if (isQuiet(rule, now)) return { label: `Quiet until ${formatDateTime(rule.quietUntil!)}`, tone: 'idle' };
  return { label: 'Running', tone: 'good' };
}
