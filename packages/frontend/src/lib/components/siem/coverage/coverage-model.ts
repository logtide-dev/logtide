/** How coverage reads on screen. Pure. */

import { ATTACK_TACTICS } from '@logtide/shared';
import type { CoverageReason, CoverageRuleInfo, CoverageState, TechniqueCoverage } from '@logtide/shared';
import CircleCheck from '@lucide/svelte/icons/circle-check';
import Contrast from '@lucide/svelte/icons/contrast';
import Circle from '@lucide/svelte/icons/circle';
import Minus from '@lucide/svelte/icons/minus';

export const COVERAGE_STATES: CoverageState[] = ['covered', 'limited', 'available', 'not_covered'];

/** Colour and symbol together: a state never depends on colour alone. */
export const STATE_STYLE: Record<
  CoverageState,
  { label: string; icon: typeof CircleCheck; tile: string; mark: string; bar: string; meaning: string }
> = {
  covered: {
    label: 'Covered',
    icon: CircleCheck,
    tile: 'border-success/60 bg-success/15',
    mark: 'text-success-text',
    bar: 'bg-success',
    meaning: 'At least one rule in production that can match your logs',
  },
  limited: {
    label: 'Limited',
    icon: Contrast,
    tile: 'border-warning/60 bg-warning/15',
    mark: 'text-warning-text',
    bar: 'bg-warning',
    meaning: 'Rules only in test, rules that cannot match yet, or only some sub-techniques',
  },
  available: {
    label: 'Available',
    icon: Circle,
    tile: 'border-info/50 bg-info/10',
    mark: 'text-info-text',
    bar: 'bg-info',
    meaning: 'Rules exist but are draft or off',
  },
  not_covered: {
    label: 'Not covered',
    icon: Minus,
    // Most of the matrix: no frame and no fill, so that the covered ones stand out.
    tile: 'border-transparent text-muted-foreground',
    mark: 'text-muted-foreground',
    bar: 'bg-muted-foreground/40',
    meaning: 'No rule, or only rules LogTide cannot run',
  },
};

export const REASON_TEXT: Record<CoverageReason, string> = {
  test_only: 'Its rules run in test: what they find opens no incident and notifies nobody.',
  missing_fields: 'Rules in production need fields your logs do not have.',
  no_logs: 'Rules in production watch a kind of log no service sends.',
  readiness_unknown: 'LogTide has not checked yet whether its rules can match your logs.',
  some_subtechniques: 'Only some of its sub-techniques are covered.',
  excepted: 'An exception that never expires catches everything a rule in production finds.',
};

export const RULE_STATE_LABEL: Record<CoverageRuleInfo['state'], string> = {
  draft: 'Draft',
  test: 'Test',
  production: 'Production',
  off: 'Off',
};

export function matchText(rule: CoverageRuleInfo): string {
  if (!rule.supported || rule.readiness === 'not_supported') return 'Not supported';
  switch (rule.readiness) {
    case 'can_match':
      return rule.matchingProjects < rule.projects
        ? `Can match in ${rule.matchingProjects} of ${rule.projects} projects`
        : 'Can match';
    case 'missing_fields':
      return rule.missing.length ? `Missing fields: ${rule.missing.join(', ')}` : 'Missing fields';
    case 'no_logs':
      return 'No logs for it';
    case 'unknown':
      return 'Not known yet';
    default:
      return 'Not checked yet';
  }
}

/** What the active exceptions of a rule hide; empty without any. */
export function exceptionText(rule: CoverageRuleInfo): string {
  if (!rule.activeExceptions) return '';
  const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
  const text = `${count(rule.activeExceptions, 'active exception', 'active exceptions')}, ${count(rule.suppressed, 'match', 'matches')} suppressed`;
  return rule.muted ? `${text}, one of them catches everything` : text;
}

/** What a screen reader says for a cell, and its tooltip. */
export function cellLabel(t: TechniqueCoverage): string {
  const count = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
  return `${t.id} ${t.name}: ${STATE_STYLE[t.state].label.toLowerCase()}, ${count(t.ruleCount, 'rule')}, ${count(t.detections, 'detection')}${t.externalDetections ? `, ${t.externalDetections.toLocaleString('en-US')} seen from Wazuh` : ''}`;
}

export interface CoverageFilter {
  state: CoverageState | '';
  platform: string;
  text: string;
  /** Only what an external source saw, whatever the rules cover. */
  external?: boolean;
}

function matches(t: TechniqueCoverage, filter: CoverageFilter): boolean {
  const text = filter.text.trim().toLowerCase();
  return (
    (!filter.state || t.state === filter.state) &&
    (!filter.external || t.externalDetections > 0) &&
    (!filter.platform || t.platforms.includes(filter.platform)) &&
    (!text || t.id.toLowerCase().includes(text) || t.name.toLowerCase().includes(text))
  );
}

/** Techniques that match, or have a sub-technique that does. */
export function filterTechniques(list: TechniqueCoverage[], filter: CoverageFilter): TechniqueCoverage[] {
  return list.filter((t) => matches(t, filter) || t.subtechniques.some((s) => matches(s, filter)));
}

/** It is shown only for its sub-techniques: they have to be seen without a click. */
export const onlySubtechniquesMatch = (t: TechniqueCoverage, filter: CoverageFilter): boolean =>
  !matches(t, filter) && t.subtechniques.some((s) => matches(s, filter));

/** The rows of the list view: each technique followed by its sub-techniques that match. */
export function listRows(all: TechniqueCoverage[], filter: CoverageFilter): TechniqueCoverage[] {
  return filterTechniques(all, filter).flatMap((t) => [t, ...t.subtechniques.filter((s) => matches(s, filter))]);
}

export interface TacticColumn {
  key: string;
  name: string;
  techniques: TechniqueCoverage[];
  /** Over every technique of the tactic, whatever the filter. */
  covered: number;
  total: number;
}

/** One column per tactic that has techniques in scope, in matrix order. */
export function tacticColumns(all: TechniqueCoverage[], shown: TechniqueCoverage[]): TacticColumn[] {
  return ATTACK_TACTICS.flatMap((tactic) => {
    const inTactic = all.filter((t) => t.tactics.includes(tactic.key));
    if (inTactic.length === 0) return [];
    return [
      {
        key: tactic.key,
        name: tactic.name,
        techniques: shown.filter((t) => t.tactics.includes(tactic.key)).sort((a, b) => a.name.localeCompare(b.name)),
        covered: inTactic.filter((t) => t.state === 'covered').length,
        total: inTactic.length,
      },
    ];
  }).filter((column) => !PRE_TACTICS.includes(column.key) || column.techniques.length > 0);
}

const PRE_TACTICS = ['reconnaissance', 'resource-development'];
