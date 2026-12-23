import type { ExceptionEstimate, SigmaException, SigmaExceptionListItem } from '@logtide/shared';
import { TRAVEL_LIMITS } from '../../siem/detectors/travel/evaluate.js';
import type { AddressView, TravelConfig } from '../../siem/detectors/travel/config.js';
import type { VolumeConfig } from '../../siem/detectors/volume/config.js';
import type { ServiceStatusView, VolumeStatusView } from '../../siem/detectors/volume/status.js';
import type { DetectorState, DetectorView } from '../../siem/detectors/types.js';
import type { EntityDetail, EntitySummary } from '../../siem/risk/entities.js';
import { cut } from './security.js';

const MAX_VALUES = 20;
const MAX_VALUE_CHARS = 200;
/** In a list each exception is shorter: fifty long ones would be a megabyte. */
const LISTED = { values: 5, valueChars: 100, textChars: 200 };
const MAX_NAMED_SERVICES = 10;
export const MAX_SERVICES_SHOWN = 50;
export const MAX_SCORE_RULES = 15;
export const MAX_QUESTIONS = 20;

const n = (value: number) => value.toLocaleString('en-US');
const plural = (count: number, one: string, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;

// ---------------------------------------------------------------------------
// Detectors
// ---------------------------------------------------------------------------

const VOLUME_LIMITS =
  'This detector counts logs and errors, it does not read them. A change must fill two windows of 15 minutes in a row, so short ones are missed ' +
  'and a notice comes about 40 minutes after the start. It needs 14 days of logs. Small numbers and slow growth are not told, the silence of a quiet ' +
  'or part time service is not told, and a service that stops on a holiday can be told as silent.';

const STATE_MEANING: Record<DetectorState, string> = {
  draft: 'Saved, looks at nothing.',
  test: 'Records what it finds. Opens no incident and tells nobody.',
  production: 'Looks at new logs and acts on what it finds.',
  off: 'Switched off.',
};

function listed(names: string[]): string {
  const shown = names.slice(0, MAX_NAMED_SERVICES).map((name) => cut(name, 100));
  return names.length > shown.length ? `${shown.join(', ')} and ${n(names.length - shown.length)} more` : shown.join(', ');
}

/** What it watches and when it speaks, in words. `reachable`: the projects the credential may read. */
export function detectorInWords(d: DetectorView, reachable: ReadonlySet<string>) {
  const channels = plural(d.channelIds.length, 'chosen channel');
  if (d.type === 'log_volume') {
    const config = d.config as unknown as VolumeConfig;
    const services = (config.services ?? []).filter((s) => reachable.has(s.projectId));
    return {
      watches: `The number of logs and errors of ${plural(services.length, 'service')}: ${listed(services.map((s) => s.service))}`,
      settings: `Sensitivity ${config.sensitivity}, compared with the same hour of the week (${config.timezone}).`,
      then: `Tells owners and admins in the app, and ${d.channelIds.length ? channels : 'the alert channels of the organization'}. Never opens an incident.`,
    };
  }
  const config = d.config as unknown as TravelConfig;
  const sources = config.signIns ?? [];
  const ranges = (config.vpnRanges ?? []).length + (config.officeRanges ?? []).length;
  return {
    watches: `Successful sign-ins of one user from two places too far apart, read from ${plural(sources.length, 'search', 'searches')}: ${listed(sources.map((s) => s.name ?? s.query))}`,
    settings:
      `Journeys faster than ${n(config.maxSpeedKmh)} km per hour and longer than ${n(config.minDistanceKm)} km. ` +
      `${plural((config.excludedUsers ?? []).length, 'account')} never judged, ${plural(ranges, 'VPN or office range')} known.`,
    then:
      [d.opensIncident && 'Opens security incidents', d.channelIds.length > 0 && `tells ${channels}`].filter(Boolean).join(' and ') ||
      'Only records what it finds',
  };
}

/** Channels as a count, email recipients and names of excluded accounts not at all. */
export function viewDetector(d: DetectorView, reachable: ReadonlySet<string>) {
  return {
    id: d.id,
    kind: d.type,
    name: d.name,
    projectId: d.projectId,
    state: d.state,
    stateMeaning: STATE_MEANING[d.state],
    severity: d.severity,
    ...detectorInWords(d, reachable),
    lastFiredAt: d.lastFiredAt,
  };
}

export const detectorLimits = (d: DetectorView): string => (d.type === 'impossible_travel' ? TRAVEL_LIMITS : VOLUME_LIMITS);

const STATUS_ORDER: ServiceStatusView['status'][] = ['anomalous', 'project_removed', 'learning', 'starting', 'watching'];

export function viewVolumeStatus(status: VolumeStatusView, reachable: ReadonlySet<string>) {
  const services = status.services
    .filter((s) => reachable.has(s.projectId))
    .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status));
  return {
    services: services.slice(0, MAX_SERVICES_SHOWN).map((s) => ({
      projectId: s.projectId,
      service: s.service,
      status: s.status,
      readyAt: s.readyAt,
      silenceWouldBeTold: s.silence === 'told',
      open: s.open,
    })),
    servicesTotal: services.length,
    // Which services are held is left out: some may be of projects out of reach.
    heldBack: status.hold ? { reason: status.hold.reason, since: status.hold.since } : null,
    countsUnreadableSince: status.unreadableSince,
    lastPassAt: status.lastPassAt,
  };
}

export function viewAddressQuestion(a: AddressView) {
  return { address: a.ip, usersSeen: a.users, incidentId: a.incidentId, askedAt: a.proposedAt };
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export function viewEntitySummary(e: EntitySummary) {
  return {
    type: e.type,
    value: e.value,
    projectId: e.projectId,
    score: e.score,
    change24h: e.score - e.previousScore,
    threshold: e.threshold,
    excluded: e.excluded,
    detections: e.detections,
    tactics: e.tactics,
    lastDetectionAt: e.lastDetectionAt,
    incidentId: e.incidentId,
  };
}

/** The contributions of a score added up by rule, most points first. */
export function scoreByRule(contributions: EntityDetail['contributions']) {
  const rules = new Map<
    string,
    { ruleId: string; sourceKind: string; title: string; severity: string; times: number; points: number; first: string; last: string }
  >();
  for (const c of contributions) {
    const known = rules.get(c.ruleId);
    if (!known) {
      rules.set(c.ruleId, {
        ruleId: c.ruleId,
        sourceKind: c.sourceKind,
        title: c.ruleTitle,
        severity: c.severity,
        times: 1,
        points: c.points,
        first: c.at,
        last: c.at,
      });
      continue;
    }
    known.times++;
    known.points += c.points;
    if (c.at < known.first) known.first = c.at;
    if (c.at > known.last) known.last = c.at;
  }
  return [...rules.values()].sort((a, b) => b.points - a.points || b.times - a.times || (a.title < b.title ? -1 : 1));
}

export function viewEntityDetail(e: EntityDetail) {
  const rules = scoreByRule(e.contributions);
  const shown = rules.slice(0, MAX_SCORE_RULES);
  const rest = rules.slice(MAX_SCORE_RULES);
  return {
    type: e.type,
    value: e.value,
    projectId: e.projectId,
    score: e.score,
    change24h: e.score - e.previousScore,
    threshold: e.threshold,
    overThreshold: !e.excluded && e.score >= e.threshold,
    excluded: e.excluded,
    tactics: e.tactics,
    // More tactics weigh more: the points below hold it already.
    tacticMultiplier: e.multiplier,
    countingFrom: e.countingFrom,
    partial: e.partial,
    pointsInIncidentsAboutOthers: e.pointsElsewhere,
    why: shown,
    // What the rules above leave out of the score.
    others: {
      rules: rest.length,
      detections: rest.reduce((sum, r) => sum + r.times, 0) + e.otherContributions,
      points: rest.reduce((sum, r) => sum + r.points, 0) + e.otherPoints,
    },
    resets: e.resets.slice(-3).map((r) => ({ at: r.at, reason: cut(r.reason, MAX_VALUE_CHARS) })),
  };
}

// ---------------------------------------------------------------------------
// Exceptions
// ---------------------------------------------------------------------------

/** What an exception would have held back, as the app counts it. */
export function viewEstimate(e: ExceptionEstimate) {
  return {
    detections: e.excluded,
    outOf: e.scanned,
    // A field of the conditions is not stored with them.
    notKnown: e.unknown,
    days: e.days,
    partial: e.truncated,
    ...(e.truncated && {
      note: `This rule found more than that in ${e.days} days: only the newest ${n(e.scanned)} detections were compared, so the real number can be higher.`,
    }),
    ...(e.scanned > 1 &&
      e.excluded === e.scanned && {
        warning: 'It would have held back every detection that was compared: the rule would be silent. Tell the person.',
      }),
  };
}

export function viewException(
  e: SigmaException & Partial<Pick<SigmaExceptionListItem, 'ruleTitle' | 'projectId' | 'createdByName'>>,
  opts: { listed?: boolean; now?: number } = {},
) {
  const now = opts.now ?? Date.now();
  const max = opts.listed ? LISTED : { values: MAX_VALUES, valueChars: MAX_VALUE_CHARS, textChars: 500 };
  return {
    id: e.id,
    ruleId: e.ruleId,
    sourceKind: e.sourceKind,
    ...(e.ruleTitle !== undefined && { ruleTitle: cut(e.ruleTitle, max.textChars), projectId: e.projectId ?? null }),
    // All of them must be met.
    conditions: e.conditions.map((c) => ({
      field: c.field,
      operator: c.operator,
      values: c.values.slice(0, max.values).map((v) => cut(v, max.valueChars)),
      ...(c.values.length > max.values && { moreValues: c.values.length - max.values }),
    })),
    reason: cut(e.reason, max.textChars),
    expiresAt: e.expiresAt,
    active: e.expiresAt === null || new Date(e.expiresAt).getTime() > now,
    ...(e.createdByName !== undefined && { createdBy: e.createdByName }),
    createdAt: e.createdAt,
    heldBack: e.hitCount,
    lastHeldBackAt: e.lastHitAt,
  };
}
