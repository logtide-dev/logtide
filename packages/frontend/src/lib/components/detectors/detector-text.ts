/** What people read about detectors. */
import type { DetectorState, DetectorType, Sensitivity } from '$lib/api/detectors';

export const KIND_LABELS: Record<DetectorType, string> = {
  impossible_travel: 'Impossible travel',
  log_volume: 'Log volume',
};

export interface KindText {
  sees: string;
  needs: string;
  /** Null when the server gives the text. */
  cannotSee: string[];
  fires: string;
}

export const KIND_TEXT: Record<DetectorType, KindText> = {
  impossible_travel: {
    sees: 'One user signing in successfully from two places that are too far apart to travel between in the time.',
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
    needs: 'At least 14 days of logs for the service. You choose the services one by one and try each on its own past first.',
    cannotSee: [
      'Anything written inside the logs: only how many there are, and how many are errors.',
      'Changes shorter than 30 minutes: two 15 minute windows in a row must be out of line.',
      'Small numbers: a few dozen logs more are never an alert.',
      'Slow growth, or a new level that lasts several days: it becomes the usual.',
      'Services that write in irregular bursts would raise too many alerts and are marked "too irregular".',
      'The silence of a service that does not write around the clock. A "log heartbeat" monitor is made for that.',
    ],
    fires: 'Tells your channels. It never opens a security incident.',
  },
};

export interface StateText {
  label: string;
  does: string;
}

export const STATE_TEXT: Record<DetectorState, StateText> = {
  draft: { label: 'Draft', does: 'Saved, not looking at anything.' },
  test: {
    label: 'Test',
    does: 'Looks at new logs and records what it finds. Nothing is sent and no incident is opened.',
  },
  production: { label: 'Production', does: 'Looks at new logs and acts on what it finds.' },
  off: { label: 'Off', does: 'Switched off. Past detections are kept.' },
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
  medium: 'Medium: at least 100 logs or 20 errors in 15 minutes.',
  high: 'High: more alerts. At least 50 logs or 10 errors in 15 minutes.',
};

export const ANOMALY_LABELS = { high: 'Too many logs', errors: 'Too many errors', silent: 'No logs' } as const;

/** "it/milan" as stored by the server, as "Milan (IT)". */
export function placeName(key: string): string {
  const slash = key.indexOf('/');
  if (slash < 0) return key;
  const city = key.slice(slash + 1).replace(/(^|[\s-])(\p{L})/gu, (_, gap, letter) => gap + letter.toUpperCase());
  return `${city || 'Unknown city'} (${key.slice(0, slash).toUpperCase()})`;
}
