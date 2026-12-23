import {
  ATTACK_TACTICS,
  type ComplianceControl,
  type CoverageRuleInfo,
  type CoverageState,
  type TechniqueCoverage,
} from '@logtide/shared';
import { cut } from './security.js';

export const MAX_STEP_RULES = 10;
export const MAX_TECHNIQUE_RULES = 50;
const MAX_STEP_TECHNIQUES = 10;

export const COVERAGE_STATE_MEANING: Record<CoverageState, string> = {
  covered: 'a rule in production can match the logs that arrive',
  limited: 'rules only in test, that cannot match yet, or only for some sub-techniques',
  available: 'rules exist but are draft or off',
  not_covered: 'no rule, or none LogTide can run',
};

export function coverageByTactic(techniques: TechniqueCoverage[]) {
  return ATTACK_TACTICS.flatMap((tactic) => {
    const own = techniques.filter((t) => t.tactics.includes(tactic.key));
    if (own.length === 0) return [];
    const count = (state: CoverageState) => own.filter((t) => t.state === state).length;
    return {
      tactic: tactic.key,
      name: tactic.name,
      covered: count('covered'),
      limited: count('limited'),
      available: count('available'),
      notCovered: count('not_covered'),
      detections: own.reduce((sum, t) => sum + t.detections, 0),
    };
  });
}

export function viewTechnique(t: TechniqueCoverage) {
  return {
    id: t.id,
    name: t.name,
    state: t.state,
    reasons: t.reasons,
    rules: t.ruleCount,
    detections: t.detections,
    ...(t.externalDetections > 0 && { seenByExternalTools: t.externalDetections }),
  };
}

export function viewCoverageRule(r: CoverageRuleInfo) {
  return {
    ruleId: r.id,
    title: cut(r.title, 200),
    level: r.level,
    state: r.state,
    canMatch: r.supported ? (r.readiness ?? 'not_checked') : 'not_supported',
    ...(r.missing.length > 0 && { missingFields: r.missing.slice(0, 10) }),
    ...(r.activeExceptions > 0 && { activeExceptions: r.activeExceptions, heldBack: r.suppressed }),
    ...(r.muted && { ignoresEverything: true }),
  };
}

/**
 * The facts the next steps of the coverage page are made of: rules that could
 * help techniques not covered yet, by what they wait for.
 */
export function coverageSteps(techniques: TechniqueCoverage[], rules: CoverageRuleInfo[]) {
  const helps = new Map<string, string[]>();
  const open = techniques.filter((t) => t.state !== 'covered');
  for (const t of open) for (const id of t.ruleIds) helps.set(id, [...(helps.get(id) ?? []), t.id]);
  const runs = (r: CoverageRuleInfo) => r.state === 'production' || r.state === 'test';

  const step = (what: string, wanted: (r: CoverageRuleInfo) => boolean) => {
    const found = rules
      .filter((r) => r.supported && helps.has(r.id) && wanted(r))
      .sort((a, b) => helps.get(b.id)!.length - helps.get(a.id)!.length || (a.title < b.title ? -1 : 1));
    return {
      what,
      rulesTotal: found.length,
      techniquesTotal: new Set(found.flatMap((r) => helps.get(r.id)!)).size,
      rules: found
        .slice(0, MAX_STEP_RULES)
        .map((r) => ({ ...viewCoverageRule(r), techniques: helps.get(r.id)!.slice(0, MAX_STEP_TECHNIQUES) })),
    };
  };
  return {
    readyInTest: step('In test and able to match. In production they would open incidents.', (r) => r.state === 'test' && r.readiness === 'can_match' && !r.muted),
    readyButOff: step('Off, and able to match. Start them in test.', (r) => r.state === 'off' && r.readiness === 'can_match'),
    waitingForLogs: step('Running, but no service sends the kind of log they read.', (r) => runs(r) && r.readiness === 'no_logs'),
    missingFields: step('Running, but the logs lack fields they need.', (r) => runs(r) && r.readiness === 'missing_fields'),
    ignoringEverything: step('In production, with an exception that never ends and ignores all they find.', (r) => r.state === 'production' && r.muted),
    techniquesWithoutAnyRule: open.filter((t) => t.state === 'not_covered' && t.ruleCount === 0).length,
  };
}

/** What a control lacks, as facts about the rules tagged for it. Says nothing about the standard. */
function missingFor(c: ComplianceControl): string[] {
  const confirmed = c.rules.filter((r) => r.status === 'confirmed');
  const proposed = c.rules.length - confirmed.length;
  const missing: string[] = [];
  if (confirmed.length === 0) missing.push('No rule is confirmed for it.');
  else if (!confirmed.some((r) => r.state === 'production')) missing.push('None of its confirmed rules is in production.');
  if (proposed > 0) missing.push(`Proposed rules an owner or admin has not looked at yet: ${proposed}.`);
  return missing;
}

export function viewControl(c: ComplianceControl) {
  const confirmed = c.rules.filter((r) => r.status === 'confirmed');
  return {
    article: c.id,
    about: c.description,
    helps: { confirmedRules: confirmed.length, inProduction: confirmed.filter((r) => r.state === 'production').length },
    found: {
      detections: c.detections,
      incidentsOpen: c.incidentsOpen,
      incidentsClosed: c.incidentsClosed,
      falsePositives: c.incidentsFalsePositive,
      meanHoursToClose: c.meanSecondsToClose === null ? null : Math.round(c.meanSecondsToClose / 360) / 10,
    },
    missing: missingFor(c),
  };
}
