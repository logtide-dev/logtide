/** The worker of the sign-ins that ingestion queued for the travel detectors. */
import { createWorker } from '../connection.js';
import { MAX_RETRIES, retryLater } from './retry-later.js';
import { SIGN_IN_QUEUE } from '../../modules/siem/detectors/trigger.js';
import { processSignIns, SignInsNotDone, tellGivenUp, type SignInBatch } from '../../modules/siem/detectors/travel/service.js';

type SignInJob = SignInBatch & { retry?: number };

/** Runs what failed again later: only the logs of the users it failed for. */
export async function processSignInJob(data: SignInJob): Promise<void> {
  try {
    await processSignIns(data);
  } catch (error) {
    const failed = error instanceof SignInsNotDone ? error : null;
    const count = (data.retry ?? 0) + 1;
    const logs = failed ? data.logs.filter((l) => failed.logIds.has(l.id)) : data.logs;
    try {
      await retryLater(SIGN_IN_QUEUE, 'detect-signins', { ...data, logs, retry: count }, count, failed?.cause ?? error);
    } catch (cause) {
      // Out of tries: somebody has to hear that it is dropped.
      if (count <= MAX_RETRIES) throw cause;
      console.error('[Travel] Giving up on sign-ins after the last retry:', cause);
      await tellGivenUp(data.organizationId, logs.length);
      return;
    }
    console.warn(`[Travel] ${logs.length} sign-ins not done, retry ${count} queued`);
  }
}

export const createSignInWorker = () =>
  createWorker<SignInJob>(SIGN_IN_QUEUE, async (job) => {
    await processSignInJob(job.data);
  });
