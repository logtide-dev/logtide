/**
 * How much of the ATT&CK matrix the detection rules of an organization cover.
 * Pure: the rules, their state, "can it match" and the detections come in.
 *
 * "Covered" means at least one rule in production that can match on the logs
 * received, never that the technique is prevented or always detected.
 */

import {
  ATTACK_NOTICE,
  ATTACK_TECHNIQUES,
  ATTACK_VERSION,
  canonicalTechniqueId,
  type AttackTechnique,
} from '@logtide/shared';
import type {
  CoverageReason,
  CoverageState,
  CoverageSummary,
  SigmaReadinessState,
  TechniqueCoverage,
} from '@logtide/shared';

export type CoverageRuleState = 'draft' | 'test' | 'production' | 'off';

export interface CoverageRule {
  id: string;
  state: CoverageRuleState;
  /** False when the engine cannot evaluate the rule. */
  supported: boolean;
  /** "Can it match", null when it was not computed yet. */
  readiness: SigmaReadinessState | null;
  /** As stored, old identifiers too. */
  techniques: readonly string[];
  /** A permanent exception suppresses everything the rule finds. */
  muted?: boolean;
}

/** Detections that carry the same techniques. */
export interface DetectionGroup {
  techniques: readonly string[];
  count: number;
  /** Found by an external tool (Wazuh): it says nothing about what LogTide covers. */
  external?: boolean;
}

export interface CoverageInput {
  rules: readonly CoverageRule[];
  detections: readonly DetectionGroup[];
  /** ATT&CK platforms the organization has; empty or missing = all. */
  platforms?: readonly string[];
  /** Also count Reconnaissance and Resource Development. */
  includePreAttack?: boolean;
}

export interface CoverageResult {
  techniques: TechniqueCoverage[];
  summary: CoverageSummary;
  /** Identifiers of rules or detections that ATT&CK no longer has or never had. */
  unknown: Array<{ id: string; ruleCount: number; detections: number }>;
}

/** Tactics that leave almost no trace in the logs of the defender. */
export const PRE_ATTACK_TACTICS = ['reconnaissance', 'resource-development'];

const RANK: Record<CoverageState, number> = { covered: 3, limited: 2, available: 1, not_covered: 0 };

function ruleCoverage(rule: CoverageRule): { state: CoverageState; reason?: CoverageReason } {
  if (!rule.supported || rule.readiness === 'not_supported') return { state: 'not_covered' };
  if (rule.state === 'draft' || rule.state === 'off') return { state: 'available' };
  if (rule.state === 'test') return { state: 'limited', reason: 'test_only' };
  if (rule.readiness === 'can_match') {
    return rule.muted ? { state: 'limited', reason: 'excepted' } : { state: 'covered' };
  }
  if (rule.readiness === null || rule.readiness === 'unknown') return { state: 'limited', reason: 'readiness_unknown' };
  return { state: 'limited', reason: rule.readiness };
}

/** The best state of a set of rules, and why it is not better. */
function stateOf(rules: Iterable<CoverageRule>): { state: CoverageState; reasons: Set<CoverageReason> } {
  let state: CoverageState = 'not_covered';
  const reasons = new Set<CoverageReason>();
  for (const rule of rules) {
    const own = ruleCoverage(rule);
    if (RANK[own.state] > RANK[state]) state = own.state;
    if (own.reason) reasons.add(own.reason);
  }
  if (state !== 'limited') reasons.clear();
  return { state, reasons };
}

export function computeCoverage(input: CoverageInput): CoverageResult {
  const rulesOf = new Map<string, Set<CoverageRule>>();
  const unknown = new Map<string, { id: string; ruleCount: number; detections: number }>();
  const unknownEntry = (id: string) => {
    let entry = unknown.get(id);
    if (!entry) unknown.set(id, (entry = { id, ruleCount: 0, detections: 0 }));
    return entry;
  };
  const read = (ids: readonly string[]) =>
    new Set(ids.map(canonicalTechniqueId).filter((id): id is string => !!id));

  for (const rule of input.rules) {
    for (const id of read(rule.techniques)) {
      if (!ATTACK_TECHNIQUES.has(id)) unknownEntry(id).ruleCount++;
      let set = rulesOf.get(id);
      if (!set) rulesOf.set(id, (set = new Set()));
      set.add(rule);
    }
  }

  // A parent counts a detection once, however many of its sub-techniques it names.
  const detectionsOf = new Map<string, number>();
  const externalOf = new Map<string, number>();
  for (const group of input.detections) {
    const ids = read(group.techniques);
    const counted = new Set(ids);
    for (const id of ids) {
      const parent = ATTACK_TECHNIQUES.get(id)?.parentId;
      if (parent) counted.add(parent);
      if (!ATTACK_TECHNIQUES.has(id)) unknownEntry(id).detections += group.count;
    }
    const totals = group.external ? externalOf : detectionsOf;
    for (const id of counted) totals.set(id, (totals.get(id) ?? 0) + group.count);
  }

  const platforms = new Set(input.platforms ?? []);
  if (platforms.size > 0 && input.includePreAttack) platforms.add('PRE');
  const inScope = (t: AttackTechnique) =>
    (input.includePreAttack || t.tactics.some((tactic) => !PRE_ATTACK_TACTICS.includes(tactic))) &&
    (platforms.size === 0 || t.platforms.some((p) => platforms.has(p)));

  const describe = (
    t: AttackTechnique,
    rules: Set<CoverageRule>,
    state: CoverageState,
    reasons: Set<CoverageReason>,
    subtechniques: TechniqueCoverage[]
  ): TechniqueCoverage => ({
    id: t.id,
    name: t.name,
    tactics: [...t.tactics],
    platforms: [...t.platforms],
    state,
    reasons: [...reasons],
    ruleIds: [...rules].map((r) => r.id),
    ruleCount: rules.size,
    detections: detectionsOf.get(t.id) ?? 0,
    externalDetections: externalOf.get(t.id) ?? 0,
    subtechniques,
  });

  const children = new Map<string, AttackTechnique[]>();
  for (const t of ATTACK_TECHNIQUES.values()) {
    if (!t.parentId || !inScope(t)) continue;
    const list = children.get(t.parentId);
    if (list) list.push(t);
    else children.set(t.parentId, [t]);
  }

  const techniques: TechniqueCoverage[] = [];
  for (const t of ATTACK_TECHNIQUES.values()) {
    if (t.parentId || !inScope(t)) continue;

    const subs = (children.get(t.id) ?? []).map((sub) => {
      const rules = rulesOf.get(sub.id) ?? new Set<CoverageRule>();
      const { state, reasons } = stateOf(rules);
      return describe(sub, rules, state, reasons, []);
    });

    const own = stateOf(rulesOf.get(t.id) ?? []);
    let { state } = own;
    const reasons = own.reasons;
    if (state !== 'covered' && subs.length > 0) {
      if (subs.every((s) => s.state === 'covered')) {
        state = 'covered';
        reasons.clear();
      } else if (subs.some((s) => s.state === 'covered')) {
        state = 'limited';
        reasons.add('some_subtechniques');
      } else if (subs.some((s) => s.state === 'limited')) {
        state = 'limited';
        for (const s of subs) for (const reason of s.reasons) reasons.add(reason);
      } else if (state === 'not_covered' && subs.some((s) => s.state === 'available')) {
        state = 'available';
      }
    }

    const rules = new Set(rulesOf.get(t.id));
    for (const sub of children.get(t.id) ?? []) for (const r of rulesOf.get(sub.id) ?? []) rules.add(r);
    techniques.push(describe(t, rules, state, reasons, subs));
  }

  const count = (state: CoverageState) => techniques.filter((t) => t.state === state).length;
  return {
    techniques,
    summary: {
      covered: count('covered'),
      limited: count('limited'),
      available: count('available'),
      notCovered: count('not_covered'),
      total: techniques.length,
    },
    unknown: [...unknown.values()],
  };
}

export const COVERAGE_NOTE =
  'Covered means at least one rule in production that can match your logs, not that you are protected.';

const LAYER: Record<CoverageState, { score: number; color: string; label: string }> = {
  covered: { score: 3, color: '#1a7f4b', label: 'Covered' },
  limited: { score: 2, color: '#d9a400', label: 'Limited' },
  available: { score: 1, color: '#7ba6d9', label: 'Available' },
  not_covered: { score: 0, color: '', label: 'Not covered' },
};

/** A layer file for MITRE ATT&CK Navigator. */
export function navigatorLayer(
  result: CoverageResult,
  meta: { organization: string; project?: string; platforms?: readonly string[]; from: string; to: string }
) {
  const day = (instant: string) => instant.slice(0, 10);
  const period = `${day(meta.from)} to ${day(meta.to)}`;
  const exported = day(new Date().toISOString());
  const listed = (t: TechniqueCoverage) => t.state !== 'not_covered' || t.detections > 0 || t.externalDetections > 0;
  const entry = (t: TechniqueCoverage, showSubtechniques: boolean) => ({
    techniqueID: t.id,
    score: LAYER[t.state].score,
    color: LAYER[t.state].color,
    comment: `${LAYER[t.state].label}. Rules: ${t.ruleCount}. Detections: ${t.detections}.${t.externalDetections > 0 ? ` Seen from Wazuh: ${t.externalDetections}.` : ''}`,
    enabled: true,
    showSubtechniques,
  });

  return {
    name: `LogTide coverage: ${meta.project ?? meta.organization}`,
    versions: { attack: ATTACK_VERSION.split('.')[0], navigator: '5.1.0', layer: '4.5' },
    domain: 'enterprise-attack',
    description: `${COVERAGE_NOTE} Detections from ${period} (UTC). ${ATTACK_NOTICE}`,
    metadata: [
      { name: 'Exported', value: exported },
      { name: 'Detections', value: period },
    ],
    ...(meta.platforms?.length ? { filters: { platforms: [...meta.platforms] } } : {}),
    techniques: result.techniques.flatMap((t) => {
      const subs = t.subtechniques.filter(listed);
      if (!listed(t) && subs.length === 0) return [];
      return [entry(t, subs.length > 0), ...subs.map((s) => entry(s, false))];
    }),
    legendItems: (['covered', 'limited', 'available'] as const).map((state) => ({
      label: LAYER[state].label,
      color: LAYER[state].color,
    })),
    hideDisabled: false,
  };
}
