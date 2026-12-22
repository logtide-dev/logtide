/**
 * Whether a log volume detector is really being judged. Silence from a job that
 * stopped looks the same as all being well, so the pages say which it is.
 */
import type { DetectorState, VolumeStatus } from '$lib/api/detectors';

/** A detector is judged once every window of 15 minutes. */
const PASS_MS = 15 * 60_000;
/** Three passes missed: not a slow one. */
const LATE_MS = 3 * PASS_MS;
/** A whole window with no sign of ingestion is not judged; a restart is shorter. */
const NO_SIGN_MS = PASS_MS;

export interface CheckProblem {
  text: string;
  since: string;
}

export const isChecking = (state: DetectorState): boolean => state === 'test' || state === 'production';

/**
 * The one thing to say, or null when all is well. `startedAt` is when the
 * detector was last switched on or changed: a new one is given time.
 */
export function checkProblem(
  status: Pick<VolumeStatus, 'lastPassAt' | 'lastReceivingAt'>,
  startedAt: string,
  now: number,
): CheckProblem | null {
  const olderThan = (at: string, ms: number) => now - new Date(at).getTime() > ms;
  const settled = olderThan(startedAt, LATE_MS);
  const { lastPassAt, lastReceivingAt } = status;

  if (!lastPassAt) {
    return settled
      ? {
          text: 'This detector has never been checked, so nothing is noticed. The background jobs of LogTide may not be running.',
          since: startedAt,
        }
      : null;
  }
  if (olderThan(lastPassAt, LATE_MS)) {
    return {
      text: 'The checks have stopped, so nothing is noticed. The background jobs of LogTide may not be running.',
      since: lastPassAt,
    };
  }
  const reason =
    'LogTide has no sign that logs can be received, so this time is not judged: a service that seems silent may not be.';
  if (!lastReceivingAt) return settled ? { text: reason, since: startedAt } : null;
  return olderThan(lastReceivingAt, NO_SIGN_MS) ? { text: reason, since: lastReceivingAt } : null;
}
