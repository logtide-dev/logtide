/** What the compliance report says about each article, from the tags and the evidence. Pure. */
import type { ComplianceControl, ComplianceReport, ComplianceRule, SigmaRuleListItem } from '@logtide/shared';
import { cannotRun, firedLately } from '../rules/readiness';

/** Why a rule in production or test would find nothing. */
export type Obstacle = 'missing_fields' | 'no_logs' | 'not_supported';

/** Rules that cannot match, by id. Null when it could not be checked. */
export type Obstacles = ReadonlyMap<string, Obstacle> | null;

export function obstacleOf(rule: SigmaRuleListItem, now = Date.now()): Obstacle | null {
  if (cannotRun(rule)) return 'not_supported';
  // The check runs once a day and can be behind what the rule already found.
  if (firedLately(rule, now)) return null;
  const state = rule.readiness?.state;
  return state === 'missing_fields' || state === 'no_logs' || state === 'not_supported' ? state : null;
}

export const confirmedRules = (control: ComplianceControl) => control.rules.filter((r) => r.status === 'confirmed');
export const suggestedRules = (control: ComplianceControl) => control.rules.filter((r) => r.status === 'proposed');

const isRunning = (rule: ComplianceRule, obstacles: Obstacles) =>
  rule.state === 'production' && !obstacles?.has(rule.ruleId);

const n = (value: number) => value.toLocaleString('en-US');
export const plural = (value: number, one: string, many: string) => `${n(value)} ${value === 1 ? one : many}`;

export interface RuleState {
  /** For the state badge. */
  state: 'active' | 'pending' | 'warning' | 'disabled';
  label: string;
}

const CANNOT: Record<Obstacle, string> = {
  missing_fields: 'cannot match: missing fields',
  no_logs: 'cannot match: no such logs',
  not_supported: 'cannot run: not supported',
};

/** The same words as the list of rules. */
export function ruleState(rule: ComplianceRule, obstacles: Obstacles): RuleState {
  if (rule.state === 'off') return { state: 'disabled', label: 'Off' };
  if (rule.state === 'draft') return { state: 'pending', label: 'Draft' };
  const obstacle = obstacles?.get(rule.ruleId);
  if (obstacle) {
    const text = CANNOT[obstacle];
    return {
      state: 'warning',
      label: rule.state === 'test' ? `In test, ${text}` : text.charAt(0).toUpperCase() + text.slice(1),
    };
  }
  return rule.state === 'test' ? { state: 'pending', label: 'In test' } : { state: 'active', label: 'Running' };
}

export interface Gap {
  kind: 'no_rule' | 'off' | 'test' | Obstacle | 'nothing_found' | 'open_incidents';
  text: string;
  /** The rules it is about: each has the way out on its own page. */
  rules: ComplianceRule[];
  link?: { href: string; label: string };
}

const RULES = '/dashboard/security/rules';
const LOG_SOURCES = '/dashboard/security/log-sources';

function openIncidentsLink(control: ComplianceControl, projectId: string | undefined): string {
  // The project is always named: without it the inbox shows the one remembered from elsewhere.
  const params = new URLSearchParams({ source: 'sigma', project: projectId ?? 'all' });
  const rules = confirmedRules(control);
  // The inbox takes one rule. With more, it shows the open incidents of every detection rule.
  if (rules.length === 1) params.set('ruleId', rules[0].ruleId);
  return `/dashboard/incidents?${params}`;
}

/** What is missing, each with the way to solve it. */
export function gapsOf(control: ComplianceControl, obstacles: Obstacles, projectId?: string): Gap[] {
  const rules = confirmedRules(control);
  const gaps: Gap[] = [];

  if (rules.length === 0) {
    const waiting = suggestedRules(control).length;
    gaps.push({
      kind: 'no_rule',
      text: waiting
        ? `No rule is confirmed for this. ${plural(waiting, 'suggested rule waits', 'suggested rules wait')} for an owner or admin to confirm.`
        : 'No rule helps with this yet.',
      rules: [],
      link: { href: RULES, label: 'Open rules' },
    });
  }

  const off = rules.filter((r) => r.state === 'off' || r.state === 'draft');
  if (off.length) {
    gaps.push({
      kind: 'off',
      text: `${plural(off.length, 'rule is off or a draft, so it finds', 'rules are off or drafts, so they find')} nothing.`,
      rules: off,
      link: { href: `${RULES}?state=off,draft`, label: 'Open rules that are off' },
    });
  }

  const test = rules.filter((r) => r.state === 'test');
  if (test.length) {
    gaps.push({
      kind: 'test',
      text: `${plural(test.length, 'rule is in test: what it finds', 'rules are in test: what they find')} is not counted here and alerts nobody.`,
      rules: test,
      link: { href: `${RULES}?state=test`, label: 'Open rules in test' },
    });
  }

  const stuck = (obstacle: Obstacle) =>
    rules.filter((r) => (r.state === 'production' || r.state === 'test') && obstacles?.get(r.ruleId) === obstacle);
  const fields = stuck('missing_fields');
  if (fields.length) {
    gaps.push({
      kind: 'missing_fields',
      text: `${plural(fields.length, 'rule cannot match: your logs lack fields it reads', 'rules cannot match: your logs lack fields they read')}.`,
      rules: fields,
      link: { href: `${LOG_SOURCES}?tab=fields`, label: 'Open field names' },
    });
  }
  const logs = stuck('no_logs');
  if (logs.length) {
    gaps.push({
      kind: 'no_logs',
      text: `${plural(logs.length, 'rule cannot match: no service is known to send the logs it reads', 'rules cannot match: no service is known to send the logs they read')}.`,
      rules: logs,
      link: { href: LOG_SOURCES, label: 'Open log sources' },
    });
  }
  const refused = stuck('not_supported');
  if (refused.length) {
    gaps.push({
      kind: 'not_supported',
      text: `LogTide cannot run ${plural(refused.length, 'rule', 'rules')}.`,
      rules: refused,
      link: { href: `${RULES}?readiness=not_supported`, label: 'Open rules LogTide cannot run' },
    });
  }

  if (!hasFindings(control) && rules.some((r) => isRunning(r, obstacles))) {
    gaps.push({
      kind: 'nothing_found',
      text: 'The running rules found nothing in this period. That can be good news, but there is no finding to show.',
      rules: [],
    });
  }

  if (control.incidentsOpen > 0) {
    const own = rules.length === 1;
    gaps.push({
      kind: 'open_incidents',
      text: `${plural(control.incidentsOpen, 'incident is', 'incidents are')} still open.`,
      rules: [],
      link: {
        href: openIncidentsLink(control, projectId),
        label: own ? 'Open its incidents' : 'Open incidents from detection rules',
      },
    });
  }
  return gaps;
}

const hasFindings = (control: ComplianceControl) =>
  control.detections + control.incidentsOpen + control.incidentsClosed > 0;

export interface EvidenceState {
  state: 'ok' | 'warning' | 'unknown';
  label: 'Has evidence' | 'Partly' | 'No evidence yet';
}

/** How much there is to show. It never says that the article is met. */
export function evidenceState(control: ComplianceControl, obstacles: Obstacles): EvidenceState {
  const running = confirmedRules(control).some((r) => isRunning(r, obstacles));
  if (!running && !hasFindings(control)) return { state: 'unknown', label: 'No evidence yet' };
  return gapsOf(control, obstacles).length > 0
    ? { state: 'warning', label: 'Partly' }
    : { state: 'ok', label: 'Has evidence' };
}

const DAY = 86_400_000;
export const reportDays = (report: Pick<ComplianceReport, 'from' | 'to'>) =>
  Math.round((new Date(report.to).getTime() - new Date(report.from).getTime()) / DAY);

/** The report in one sentence. */
export function summaryText(report: ComplianceReport, noun: [string, string]): string {
  const articles = plural(report.controls.length, noun[0], noun[1]);
  const all = new Set(report.controls.flatMap((c) => confirmedRules(c).map((r) => r.ruleId)));
  if (all.size === 0) return `${articles}, no confirmed rule helps with them yet.`;

  // One detection counts for every article its rule helps with, so the numbers never add up. An article
  // with all the rules has the exact totals; without one, the highest is the least there can be.
  const exact = report.controls.some((c) => confirmedRules(c).length === all.size);
  const detections = Math.max(...report.controls.map((c) => c.detections));
  const incidents = Math.max(...report.controls.map((c) => c.incidentsOpen + c.incidentsClosed));
  const least = exact || detections === 0 ? '' : 'at least ';
  return (
    `${articles}, ${plural(all.size, 'rule helps', 'rules help')} with them, ` +
    `${least}${plural(detections, 'detection', 'detections')} and ${plural(incidents, 'incident', 'incidents')} ` +
    `in ${plural(reportDays(report), 'day', 'days')}.`
  );
}

export function duration(seconds: number | null): string {
  if (seconds === null) return 'None closed';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min`;
  if (seconds < 172800) return `${(seconds / 3600).toFixed(1)} h`;
  return `${(seconds / 86400).toFixed(1)} days`;
}

/** An identifier such as "Art. 21(2)(b)" is not one for HTML: spaces split the reference. */
export const anchorOf = (control: string) => `control-${control.replace(/[^A-Za-z0-9]+/g, '-')}`;
