/** What people read about detectors. */
import type { DetectorState, DetectorType, Sensitivity } from '$lib/api/detectors';

export const KIND_LABELS: Record<DetectorType, string> = {
  impossible_travel: 'Impossible travel',
  log_volume: 'Log volume',
};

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
    fires: 'Opens a security incident and, if you choose channels, tells them.',
  },
  log_volume: {
    sees: 'A service that writes far more logs or far more errors than usual, or that stops writing, compared with the same hour of the week.',
    example: 'The nightly export usually writes 2,000 logs on Monday at 3:00. This Monday it wrote none.',
    needs: 'At least 14 days of logs for the service. You choose the services one by one and try each on its own past first.',
    cannotSee: [
      'Anything written inside the logs: only how many there are, and how many are errors.',
      'A change has to fill two 15 minute windows in a row, so short ones are missed. A notice comes about 40 minutes or more after the change starts, later for a sender whose logs arrive late.',
      'Small numbers: under 50 to 200 logs, or 10 to 50 errors, in 15 minutes (by sensitivity) is never too many. A steady service has to write about twice its usual to be told.',
      'Slow growth (about 10 percent a week), or a new level seen on 3 days out of 7: it becomes the usual.',
      'Services that write in irregular bursts would raise too many alerts and are marked "too irregular".',
      'The silence of a quiet or part time service. It is told only for services that write in at least 9 of 10 windows, at hours where they always wrote and usually write 10 logs or more in 15 minutes (20 on Low). For a job that runs now and then, a "log heartbeat" monitor is made for that.',
    ],
    fires: 'Tells your channels. It never opens a security incident. In test, nothing is sent.',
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

export function productionActions(detector: {
  type: DetectorType;
  opensIncident: boolean;
  channelIds: string[];
}): string {
  const channels = detector.channelIds.length;
  const told = `${channels} chosen ${channels === 1 ? 'channel' : 'channels'}`;
  if (detector.type === 'log_volume') {
    return channels
      ? `It will tell ${told}.`
      : 'It will tell the alert channels of the organization, or owners and admins by email if there are none.';
  }
  if (detector.opensIncident) {
    return channels
      ? `It will open security incidents and tell ${told}.`
      : 'It will open security incidents. They are announced like any new incident.';
  }
  return channels
    ? `It will tell ${told}, without opening incidents.`
    : 'It will only record detections: no incident and no channel is chosen.';
}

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
