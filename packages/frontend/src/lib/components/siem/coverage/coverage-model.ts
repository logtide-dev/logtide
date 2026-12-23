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

/** The sub-techniques to show with a filter on: the ones it asks for. */
export const matchingSubtechniques = (t: TechniqueCoverage, filter: CoverageFilter): TechniqueCoverage[] =>
  t.subtechniques.filter((s) => matches(s, filter));

export interface TacticColumn {
  key: string;
  name: string;
  techniques: TechniqueCoverage[];
  /** Every technique of the tactic, whatever the filter. The counts are over these. */
  all: TechniqueCoverage[];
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
        all: inTactic,
        covered: inTactic.filter((t) => t.state === 'covered').length,
        total: inTactic.length,
      },
    ];
  }).filter((column) => !PRE_TACTICS.includes(column.key) || column.techniques.length > 0);
}

const PRE_TACTICS = ['reconnaissance', 'resource-development'];

/** What the attacker does in a tactic, for somebody who never heard of it. */
export const TACTIC_TEXT: Record<string, string> = {
  reconnaissance: 'The attacker gathers information about you',
  'resource-development': 'The attacker prepares servers, accounts and tools',
  'initial-access': 'The attacker finds a way in',
  execution: 'The attacker runs code on your systems',
  persistence: 'The attacker makes sure to get back in',
  'privilege-escalation': 'The attacker gains more rights',
  stealth: 'The attacker hides among normal activity',
  'defense-impairment': 'The attacker weakens or switches off your defenses',
  'credential-access': 'The attacker steals passwords and keys',
  discovery: 'The attacker looks around to learn what you have',
  'lateral-movement': 'The attacker moves from one system to the next',
  collection: 'The attacker gathers the data worth taking',
  'command-and-control': 'The attacker controls your systems from outside',
  exfiltration: 'The attacker takes the data away',
  impact: 'The attacker destroys, encrypts or stops things',
};

export interface TacticGroups {
  /** Covered and limited: what works today. */
  now: TechniqueCoverage[];
  /** Rules exist and only have to be switched on or added. */
  soon: TechniqueCoverage[];
  rest: TechniqueCoverage[];
}

export function tacticGroups(techniques: TechniqueCoverage[], ready: Set<string>): TacticGroups {
  const now = [
    ...techniques.filter((t) => t.state === 'covered'),
    ...techniques.filter((t) => t.state === 'limited'),
  ];
  const others = techniques.filter((t) => t.state === 'available' || t.state === 'not_covered');
  const soon = (t: TechniqueCoverage) => t.state === 'available' || ready.has(t.id);
  return { now, soon: others.filter(soon), rest: others.filter((t) => !soon(t)) };
}

export const rulesById = (rules: CoverageRuleInfo[]): Map<string, CoverageRuleInfo> => new Map(rules.map((r) => [r.id, r]));

/** Rules that count: in production, able to match, and not silenced for good. */
export const coveringRules = (t: TechniqueCoverage, rules: Map<string, CoverageRuleInfo>): number =>
  t.ruleIds.filter((id) => {
    const rule = rules.get(id);
    return !!rule && rule.supported && rule.state === 'production' && rule.readiness === 'can_match' && !rule.muted;
  }).length;

/** Techniques with a rule, on or not, that can match the logs that arrive. */
export function withinReach(techniques: TechniqueCoverage[], rules: Map<string, CoverageRuleInfo>): number {
  const can = (id: string) => rules.get(id)?.supported && rules.get(id)?.readiness === 'can_match';
  return techniques.filter((t) => t.state === 'covered' || t.ruleIds.some(can)).length;
}

/** Shades of the matrix, by how many rules cover a technique. The number is always written too. */
export const SHADES = [
  { from: 1, label: '1 rule', tile: 'border-success/40 bg-success/10' },
  { from: 2, label: '2 to 4 rules', tile: 'border-success/60 bg-success/25' },
  { from: 5, label: '5 or more rules', tile: 'border-success bg-success/40' },
];
export const shadeOf = (count: number) => [...SHADES].reverse().find((s) => count >= s.from) ?? SHADES[0];
