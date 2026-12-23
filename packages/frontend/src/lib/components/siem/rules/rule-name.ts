import type { SigmaRuleListItem } from '@logtide/shared';

/** The name of a rule without the "[Pack]" some titles start with, and that pack for a quiet place beside it. */
export function ruleName(rule: Pick<SigmaRuleListItem, 'title' | 'source'>): { name: string; pack: string | null } {
  const found = rule.source === 'pack' ? /^\[([^\]]+)\]\s+(\S.*)$/.exec(rule.title) : null;
  return found ? { name: found[2], pack: found[1] } : { name: rule.title, pack: null };
}
