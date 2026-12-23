/** What people read about detectors. */
import type { Detector, DetectorState, DetectorType, Sensitivity, TravelConfig, VolumeConfig, VolumeStatus } from '$lib/api/detectors';
import { severityLabel } from '$lib/utils/severity';

export const KIND_LABELS: Record<DetectorType, string> = {
  impossible_travel: 'Impossible travel',
  log_volume: 'Log volume',
};

/** As the server allows (MAX_DETECTORS_PER_ORGANIZATION). */
export const MAX_DETECTORS = 20;

export interface KindText {
  sees: string;
  /** One case it would notice, for somebody who has never used one. */
  example: string;
  needs: string;
  /** Null when the server gives the text. */
  cannotSee: string[];
  fires: string;
}

export const KIND_TEXT: Record<DetectorType, KindText> = {
  impossible_travel: {
    sees: 'One user signing in successfully from two places that are too far apart to travel between in the time.',
    example: 'Anna signs in from Milan at 9:00 and from Singapore at 9:40: one of the two is probably not Anna.',
    needs: 'Logs of successful sign-ins with the user and the public IP address. The place comes from the address.',
    cannotSee: [
      'Failed sign-ins: only successful ones are compared.',
      'Users whose name is redacted in your logs.',
      'With masked IP addresses, the lists of VPN and office addresses cannot be applied.',
    ],
    fires:
      'Opens a security incident, announced like any new one: in the app to every member if it is high or critical, else to owners and admins, and to destinations or by email. With incidents off, only the destinations you choose are told.',
  },
  log_volume: {
    sees: 'A service that writes far more logs or far more errors than usual, or that stops writing, compared with the same hour of the week.',
    example:
      'The checkout service writes logs around the clock, about 2,000 every 15 minutes on a Monday morning. This Monday at 9:00 it writes none.',
    needs: 'At least 14 days of logs for the service. You choose the services one by one and try each on its own past first.',
    cannotSee: [
      'Anything written inside the logs: only how many there are, and how many are errors.',
      'A change has to fill two 15 minute windows in a row, so short ones are missed. A notice comes about 40 minutes or more after the change starts, later for a sender whose logs arrive late.',
      'Small numbers: under 50 to 200 logs, or 10 to 50 errors, in 15 minutes (by sensitivity) is never too many. A steady service has to write about twice its usual to be told.',
      'Slow growth (about 10 percent a week), or a new level seen on 3 days out of 7: it becomes the usual.',
      'Services that write in irregular bursts would raise too many alerts and are marked "too irregular".',
      'The silence of a quiet or part time service. It is told only for services that write in at least 9 of 10 windows, at hours where they always wrote and usually write 10 logs or more in 15 minutes (20 on Low). For a job that runs now and then, a "log heartbeat" monitor is made for that.',
      'Holidays: there is no calendar of them, so a service that stops on a holiday, and usually writes on that day of the week, can be told as silent.',
    ],
    fires:
      'Owners and admins get an in-app notice, and the destinations you choose are told, else the alert destinations of the organization, else owners and admins by email. It never opens a security incident. In test, nothing is sent.',
  },
};

export interface StateText {
  label: string;
  does: string;
  /** The same in a few words, for a list. */
  short: string;
}

export const STATE_TEXT: Record<DetectorState, StateText> = {
  draft: { label: 'Draft', does: 'Saved, not looking at anything.', short: 'Not looking yet' },
  test: {
    label: 'Test',
    does: 'Looks at new logs and records what it finds. Nothing is sent and no incident is opened.',
    short: 'Records only, tells nobody',
  },
  production: { label: 'Production', does: 'Looks at new logs and acts on what it finds.', short: 'Acts on what it finds' },
  off: { label: 'Off', does: 'Switched off. Past detections are kept.', short: 'Not looking' },
};

type Acting = Pick<Detector, 'type' | 'opensIncident' | 'channelIds'>;

function actions(detector: Acting, tell: string, open: string, record: string): string {
  const channels = detector.channelIds.length;
  const told = `${channels} chosen ${channels === 1 ? 'destination' : 'destinations'}`;
  if (detector.type === 'log_volume') {
    return channels
      ? `${tell} owners and admins in the app, and ${told}.`
      : `${tell} owners and admins in the app, and the alert destinations of the organization (owners and admins by email if there are none).`;
  }
  if (detector.opensIncident) {
    return channels
      ? `${open} security incidents and ${tell} ${told}.`
      : `${open} security incidents. They are announced like any new incident.`;
  }
  return channels
    ? `${tell} ${told}, without opening incidents.`
    : `Only ${record} detections: no incident and no destination is chosen.`;
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What it does in production, for somebody about to move it there. */
export function productionActions(detector: Acting): string {
  const text = actions(detector, 'tell', 'open', 'record');
  return `It will ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

/** The same for one that is in production now. */
export const actsNow = (detector: Acting): string => sentence(actions(detector, 'tells', 'opens', 'records'));

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const and = (names: string[]) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const FEW = 3;
const few = (names: string[]) => (names.length > FEW ? `${names.slice(0, FEW - 1).join(', ')} and ${names.length - FEW + 1} more` : and(names));

/** Its settings as lines to read: what it watches, its limits, what happens then. */
export function settingsInWords(detector: Pick<Detector, 'type' | 'config' | 'severity' | 'opensIncident' | 'channelIds'>, project: string) {
  const channels = detector.channelIds.length;
  const severity = `Severity ${severityLabel(detector.severity)}`;
  if (detector.type === 'log_volume') {
    const c = detector.config as unknown as VolumeConfig;
    const names = (c.services ?? []).map((s) => s.service);
    return {
      watches: `${count(names.length, 'service')}: ${few(names)}.`,
      limits: `Sensitivity ${c.sensitivity}, compared with the same hour of the week (${c.timezone}).`,
      then: `${severity}, tells owners and admins in the app and ${channels ? count(channels, 'destination') : 'the alert destinations of the organization'}.`,
    };
  }
  const c = detector.config as unknown as TravelConfig;
  const named = (c.signIns ?? []).flatMap((s) => (s.name ? [s.name] : []));
  const nameless = (c.signIns ?? []).length - named.length;
  const what =
    named.length > 0
      ? `${few(named)} sign-ins${nameless > 0 ? ` and ${count(nameless, 'other source')}` : ''}`
      : `sign-ins from ${count(nameless, 'search', 'searches')}`;
  const known = (c.vpnRanges ?? []).length + (c.officeRanges ?? []).length;
  const told = channels ? `tells ${count(channels, 'destination')}` : '';
  const acts = [detector.opensIncident ? 'opens an incident' : '', told].filter(Boolean).join(' and ');
  return {
    watches: `${what} in ${project}.`,
    limits:
      `Journeys faster than ${c.maxSpeedKmh.toLocaleString('en-US')} km per hour and longer than ${c.minDistanceKm.toLocaleString('en-US')} km.` +
      ((c.excludedUsers ?? []).length > 0 ? ` ${count(c.excludedUsers.length, 'account')} never judged.` : '') +
      (known > 0 ? ` ${count(known, 'VPN or office range')} known.` : ''),
    then: `${severity}, ${acts || 'only records what it finds'}.`,
  };
}

/** "9 as usual, 1 unusual, 2 learning": how the watched services are. */
export function servicesInWords(services: VolumeStatus['services']): string {
  const how = (...states: Array<VolumeStatus['services'][number]['status']>) => services.filter((s) => states.includes(s.status)).length;
  const parts: Array<[number, string]> = [
    [how('anomalous'), 'unusual'],
    [how('watching'), 'as usual'],
    [how('starting', 'learning'), 'learning'],
    [how('project_removed'), 'not watched'],
  ];
  return parts
    .filter(([n]) => n > 0)
    .map(([n, text]) => `${n.toLocaleString('en-US')} ${text}`)
    .join(', ');
}

/** Which services can be told as silent: said where they are chosen. */
export const silenceCondition = (sensitivity: Sensitivity) =>
  `A silence is noticed only for a service that writes in at least 9 of every 10 windows of 15 minutes, at hours where it always wrote and usually writes ${sensitivity === 'low' ? 20 : 10} logs or more.`;

export const SENSITIVITY_TEXT: Record<Sensitivity, string> = {
  low: 'Low: fewer alerts. At least 200 logs or 50 errors in 15 minutes, and far above usual.',
  medium: 'Medium: at least 100 logs or 20 errors in 15 minutes, and far above usual.',
  high: 'High: more alerts. At least 50 logs or 10 errors in 15 minutes, and above usual.',
};

export const ANOMALY_LABELS = { high: 'Too many logs', errors: 'Too many errors', silent: 'No logs' } as const;

/** "it/milan" as stored by the server, as "Milan (IT)". */
export function placeName(key: string): string {
  const slash = key.indexOf('/');
  if (slash < 0) return key;
  const city = key.slice(slash + 1).replace(/(^|[\s-])(\p{L})/gu, (_, gap, letter) => gap + letter.toUpperCase());
  return `${city || 'Unknown city'} (${key.slice(0, slash).toUpperCase()})`;
}
