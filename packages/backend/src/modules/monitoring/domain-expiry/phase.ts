/**
 * Expiry phases and what a change between them announces. Pure: the database
 * work around it lives in check.ts.
 */

export type ExpiryPhase = 'ok' | 'warning' | 'critical' | 'expired';

export interface ExpiryThresholds {
  warningDays: number;
  criticalDays: number;
}

/** The phase reached, with what it was computed from; stored with the monitor status. */
export interface ExpiryState extends ExpiryThresholds {
  phase: ExpiryPhase;
  expiresAt: string;
  /** The monitor was paused since: the incident and page are closed, only a renewal still refers to this. */
  paused?: true;
}

export interface ExpiryChange {
  /**
   * `silent` moves the phase down without a renewal: nothing to announce.
   * `needs_date`: the registry publishes none and none was entered.
   */
  kind: 'expiring' | 'expired' | 'renewed' | 'silent' | 'needs_date';
  phase: ExpiryPhase;
  previousPhase: ExpiryPhase;
}

const DAY_MS = 86_400_000;

export const PHASE_RANK: Record<ExpiryPhase, number> = { ok: 0, warning: 1, critical: 2, expired: 3 };

export function phaseFor(expiresAt: Date, now: Date, cfg: ExpiryThresholds): ExpiryPhase {
  const days = (expiresAt.getTime() - now.getTime()) / DAY_MS;
  if (days <= 0) return 'expired';
  if (days <= cfg.criticalDays) return 'critical';
  if (days <= cfg.warningDays) return 'warning';
  return 'ok';
}

export function daysRemaining(expiresAt: Date, now: Date): number {
  return Math.floor((expiresAt.getTime() - now.getTime()) / DAY_MS);
}

/** A `YYYY-MM-DD` typed by a user, meaning the end of that day in UTC. */
export function parseManualDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T23:59:59Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value) ? date : null;
}

/**
 * The next stored state for a date that was just read, and the change to act on.
 * The phase only goes down when the date moved later by at least a day (a
 * renewal) or the thresholds changed, so a date wobbling by hours between two
 * sources never announces a phase twice.
 */
export function advanceExpiry(
  previous: ExpiryState | null,
  expiresAt: Date,
  now: Date,
  cfg: ExpiryThresholds
): { state: ExpiryState; change: ExpiryChange | null } {
  const phase = phaseFor(expiresAt, now, cfg);
  const previousPhase = previous?.phase ?? 'ok';
  const state: ExpiryState = {
    phase,
    expiresAt: expiresAt.toISOString(),
    warningDays: cfg.warningDays,
    criticalDays: cfg.criticalDays,
  };
  const step = PHASE_RANK[phase] - PHASE_RANK[previousPhase];

  if (step > 0) {
    return { state, change: { kind: phase === 'expired' ? 'expired' : 'expiring', phase, previousPhase } };
  }
  if (step === 0) return { state, change: null };

  const renewed = expiresAt.getTime() - Date.parse(previous!.expiresAt) >= DAY_MS;
  if (renewed) return { state, change: { kind: 'renewed', phase, previousPhase } };
  if (previous!.warningDays !== cfg.warningDays || previous!.criticalDays !== cfg.criticalDays) {
    return { state, change: { kind: 'silent', phase, previousPhase } };
  }
  return { state: previous!, change: null };
}
