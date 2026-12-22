/** The worker of the sign-ins that ingestion queued for the travel detectors. */
import { createWorker } from '../connection.js';
import { SIGN_IN_QUEUE } from '../../modules/siem/detectors/trigger.js';
import { processSignIns, type SignInBatch } from '../../modules/siem/detectors/travel/service.js';

export const createSignInWorker = () =>
  createWorker<SignInBatch>(SIGN_IN_QUEUE, async (job) => {
    await processSignIns(job.data);
  });
