/** What the page of an entity says first, made from the detections it has loaded. */
import type { EntityDetail } from '$lib/api/risk';
import { formatDateShort, formatTimestamp } from '$lib/utils/datetime';
import { severityWeight } from '$lib/utils/severity';
import { n, pointsText } from './entity-text';

export type Contribution = EntityDetail['contributions'][number];

/** The server lists the newest incidents, up to this many. */
const INCIDENTS_LISTED = 20;

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const inWords = (value: number) => WORDS[value] ?? n(value);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function scoreText(score: number, threshold: number): string {
  const line = `the ${n(threshold)} that open an incident`;
  const ratio = threshold > 0 ? score / threshold : 0;
  if (ratio < 1) return `${pointsText(score)}, ${n(threshold - score)} below ${line}.`;
  if (ratio === 1) return `${pointsText(score)}, exactly ${line}.`;
  if (ratio < 2) return `${pointsText(score)}, over ${line}.`;
  const whole = Math.floor(ratio);
  const times = whole === 2 ? 'twice' : `${inWords(whole)} times`;
  return `${pointsText(score)}, ${ratio > whole ? 'more than ' : ''}${times} ${line}.`;
}

export interface RuleGroup {
  key: string;
  ruleId: string;
  sourceKind: Contribution['sourceKind'];
  title: string;
  /** The worst one, when a rule has made several. */
  severity: Contribution['severity'];
  count: number;
  points: number;
  services: string[];
  first: string;
  last: string;
  /** Newest first. */
  detections: Contribution[];
}

const ms = (at: string) => new Date(at).getTime();

/** One entry per rule, the one with the most points first. */
export function groupByRule(contributions: Contribution[]): RuleGroup[] {
  const byRule = new Map<string, Contribution[]>();
  for (const c of contributions) {
    const key = `${c.sourceKind}:${c.ruleId || c.ruleTitle}`;
    const list = byRule.get(key);
    if (list) list.push(c);
    else byRule.set(key, [c]);
  }
  return [...byRule]
    .map(([key, list]) => {
      const services = [...new Set(list.map((c) => c.service))];
      const detections = [...list].sort((a, b) => ms(b.at) - ms(a.at));
      const newest = detections[0];
      return {
        key,
        ruleId: newest.ruleId,
        sourceKind: newest.sourceKind,
        title: newest.ruleTitle,
        severity: list.reduce((worst, c) => (severityWeight(c.severity) > severityWeight(worst) ? c.severity : worst), newest.severity),
        count: list.length,
        points: list.reduce((sum, c) => sum + c.points, 0),
        services,
        first: detections[detections.length - 1].at,
        last: newest.at,
        detections,
      };
    })
    .sort((a, b) => b.points - a.points || b.count - a.count);
}

export const timesText = (count: number) => (count === 1 ? 'once' : `${n(count)} times`);

/** Two names, then how many more. */
export function listed(names: string[]): string {
  if (names.length > 2) return `${names.slice(0, 2).join(', ')} and ${n(names.length - 2)} more`;
  return names.join(' and ');
}

function sinceText(first: string, now: Date): string {
  const day = formatDateShort(first);
  if (day === formatDateShort(now)) return 'today';
  if (day === formatDateShort(new Date(now.getTime() - 86_400_000))) return 'since yesterday';
  return `since ${formatTimestamp(first, { dateOnly: true })}`;
}

/** `others`: detections that count and were not loaded. Their rules, places and times are not known. */
export function firedText(groups: RuleGroup[], others: number, now = new Date()): string {
  if (groups.length === 0) return 'Nothing counts at the moment.';
  const detectors = groups.filter((g) => g.sourceKind === 'detector').length;
  const one = detectors === groups.length ? 'detector' : 'rule';
  const noun = groups.length === 1 && others === 0 ? one : detectors > 0 && detectors < groups.length ? 'rules and detectors' : `${one}s`;
  const count = groups.reduce((sum, g) => sum + g.count, 0) + others;
  const where = listed([...new Set(groups.flatMap((g) => g.services))]);
  if (others > 0) {
    return `At least ${inWords(groups.length)} ${groups.length === 1 ? one : noun} fired ${timesText(count)}, mainly on ${where}.`;
  }
  const first = groups.reduce((min, g) => (ms(g.first) < ms(min) ? g.first : min), groups[0].first);
  return `${capital(inWords(groups.length))} ${noun} fired ${timesText(count)} on ${where} ${sinceText(first, now)}.`;
}

export type EntityIncident = EntityDetail['incidents'][number] & {
  /** Time of the newest loaded detection of this entity in it, null when none was loaded. */
  last: string | null;
  detections: number;
};

export function incidentsOf(entity: Pick<EntityDetail, 'incidents' | 'contributions' | 'otherContributions'>): {
  open: EntityIncident[];
  closed: EntityIncident[];
  /** There may be older ones the server did not list. */
  cut: boolean;
} {
  const seen = new Map<string, { last: string; detections: number }>();
  for (const c of entity.contributions) {
    if (!c.incidentId) continue;
    const known = seen.get(c.incidentId);
    if (!known) seen.set(c.incidentId, { last: c.at, detections: 1 });
    else {
      known.detections++;
      if (ms(c.at) > ms(known.last)) known.last = c.at;
    }
  }
  const all = entity.incidents.map((i) => ({ ...i, last: seen.get(i.id)?.last ?? null, detections: seen.get(i.id)?.detections ?? 0 }));
  const isClosed = (i: EntityIncident) => i.status === 'resolved' || i.status === 'false_positive';
  return {
    open: all.filter((i) => !isClosed(i)),
    closed: all.filter(isClosed),
    cut: all.length >= INCIDENTS_LISTED && (seen.size > all.length || entity.otherContributions > 0),
  };
}

export function nextStep(entity: Pick<EntityDetail, 'score' | 'threshold' | 'excluded' | 'partial'>, openIncidents: number): string {
  const excluded = entity.excluded ? 'It is excluded, so its score opens no incident. ' : '';
  if (openIncidents === 1) return `${excluded}Start from its open incident.`;
  if (openIncidents > 1) return `${excluded}Start from its open incidents, the newest first.`;
  if (excluded) return excluded.trim();
  if (entity.partial) return 'No incident is open. The number is not exact, so look at what counts below.';
  if (entity.score >= entity.threshold) return 'No incident is open for these points. Look at what counts below.';
  return 'No incident is open: nothing to do for now.';
}
