import { SIGMA_READINESS_STATES, type SigmaReadinessState, type SigmaRuleListItem } from '@logtide/shared';
import { describeLogsource } from '../shared/plain-logsource';

export type ReadinessKey = SigmaReadinessState | 'unchecked';

const LABEL: Record<SigmaReadinessState, string> = {
  can_match: 'Can match',
  missing_fields: 'Missing fields',
  unknown: 'Not known yet',
  no_logs: 'No matching logs',
  not_supported: 'Not supported',
};

export const READINESS_STATES = SIGMA_READINESS_STATES.map((value) => ({ value, label: LABEL[value] }));

export interface ReadinessView {
  key: ReadinessKey;
  label: string;
  /** What is going on, in one or two sentences. */
  what: string;
  /** What to do about it. Empty when nothing is wrong. */
  fix: string;
  missing: string[];
  problems: string[];
  /** Where the fix is, if it is on another page. */
  link?: { href: string; label: string };
}

type Rule = Pick<SigmaRuleListItem, 'readiness' | 'supported' | 'supportProblems' | 'logsource'> &
  Partial<Pick<SigmaRuleListItem, 'hits7d' | 'testHits7d' | 'lastFiredAt'>>;

const LATELY_MS = 7 * 24 * 60 * 60 * 1000;

/** It matched in the days the check looks at: whatever the check found, it can match. */
export function firedLately(rule: Partial<Pick<SigmaRuleListItem, 'hits7d' | 'testHits7d' | 'lastFiredAt'>>, now = Date.now()): boolean {
  if ((rule.hits7d ?? 0) > 0 || (rule.testHits7d ?? 0) > 0) return true;
  return !!rule.lastFiredAt && now - new Date(rule.lastFiredAt).getTime() < LATELY_MS;
}

/**
 * A rule with a count LogTide cannot apply: it keeps running, on every single
 * match. The field comes with the API that reports it.
 */
export function ignoresCount(rule: object): boolean {
  return (rule as { ignoresCount?: boolean }).ignoresCount === true;
}

/** True when the engine cannot run the rule at all. */
export function cannotRun(rule: { supported?: boolean }): boolean {
  return rule.supported === false && !ignoresCount(rule);
}

/** Why the rule would find nothing in the logs that arrive now, or null. */
export function cannotMatchNow(rule: Pick<SigmaRuleListItem, 'readiness'>): string | null {
  const state = rule.readiness?.state;
  if (state === 'no_logs') return 'No logs of the kind it reads arrived in the last 7 days.';
  if (state !== 'missing_fields') return null;
  const missing = rule.readiness?.missing ?? [];
  return `Your logs lack fields it reads${missing.length > 0 ? `: ${missing.join(', ')}` : ''}.`;
}

export const IGNORES_COUNT_TEXT = {
  what: 'This rule asks for a number of matches before it fires. LogTide cannot count matches yet, so it fires on every single one.',
  fix: 'Add exceptions for what is expected, switch the rule off, or make a custom copy and narrow what it looks for.',
};

export function readinessView(rule: Rule): ReadinessView {
  const base = { missing: [] as string[], problems: [] as string[], fix: '' };
  const key: ReadinessKey = cannotRun(rule) ? 'not_supported' : (rule.readiness?.state ?? 'unchecked');
  const label = READINESS_STATES.find((s) => s.value === key)?.label ?? 'Not checked yet';
  const needs = describeLogsource(rule.logsource ?? {});

  // The check runs once a day and can be behind what the rule already found.
  if ((key === 'no_logs' || key === 'missing_fields') && firedLately(rule)) {
    const saw = key === 'no_logs' ? `saw no logs of the kind it reads (${needs})` : 'found fields it reads missing';
    return {
      ...base,
      key,
      label: 'Yes, it fired lately',
      missing: key === 'missing_fields' ? (rule.readiness?.missing ?? []) : [],
      what: `The last check ${saw}, but the rule fired in the last 7 days, so it can match.`,
    };
  }

  switch (key) {
    case 'can_match':
      return {
        ...base,
        key,
        label,
        what: 'Your logs of the last 7 days have what this rule reads. This is an estimate, not a promise.',
      };
    case 'missing_fields':
      return {
        ...base,
        key,
        label,
        missing: rule.readiness?.missing ?? [],
        what: 'The right kind of logs arrive, but they lack fields this rule reads.',
        fix: 'If your logs carry these under another name, add that name under Field names on the Log sources page. Otherwise send the fields from the source, for example with a log pipeline.',
        link: { href: '/dashboard/security/log-sources?tab=fields', label: 'Open field names' },
      };
    case 'unknown':
      return {
        ...base,
        key,
        label,
        what: 'A service this rule may read from has not been looked at yet, or could not be read. LogTide tries again by itself.',
      };
    case 'no_logs':
      return {
        ...base,
        key,
        label,
        what: `No service is known to send what this rule reads: ${needs}.`,
        fix: 'If one of your services sends these logs, tell LogTide which one on the Log sources page. If none does, the rule cannot fire.',
        link: { href: '/dashboard/security/log-sources', label: 'Open log sources' },
      };
    case 'not_supported':
      return {
        ...base,
        key,
        label,
        problems: (rule.supportProblems ?? []).map((p) => p.message),
        what: 'LogTide cannot run this rule, so it stays off.',
        fix: 'Edit a custom copy and remove the unsupported part, or leave the rule off.',
      };
    default:
      return {
        ...base,
        key,
        label,
        what: 'This rule has not been compared with your logs yet. It happens in the background.',
      };
  }
}

/** True when the logs that arrive now give the rule nothing to find, and somebody can do something about it. */
export function readinessProblem(rule: Rule): boolean {
  const { key, fix } = readinessView(rule);
  return key === 'not_supported' || fix !== '';
}
