import { hub } from '@logtide/core';
import type { AlertEvaluationResult, AlertNotificationJobData } from '../../modules/alerts/types.js';
import { isInternalLoggingEnabled } from '../../utils/internal-logger.js';
import { createQueue } from '../connection.js';
import { enqueueAlertResults } from './alert-evaluation.js';

/** `fn`, skipped while an earlier call of it is still running in this process. */
export function singleFlight(name: string, fn: () => Promise<void>): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) {
      console.warn(`${name} already in progress, skipping...`);
      return;
    }
    running = true;
    try {
      await fn();
    } finally {
      running = false;
    }
  };
}

/**
 * Queue the notifications of an evaluation run (one key per notification, see alert-evaluation.ts).
 * Rejects when the queue did not take them all.
 */
export async function queueAlertResults(results: AlertEvaluationResult[], durationMs: number): Promise<void> {
  if (results.length === 0) {
    if (isInternalLoggingEnabled()) {
      hub.captureLog('debug', `Alert check completed, no alerts triggered`, { checkDuration_ms: durationMs });
    }
    return;
  }

  const byKind = { triggered: 0, renotify: 0, resolved: 0, checks_failing: 0, checks_recovered: 0, checks_stopped: 0 };
  for (const result of results) byKind[result.kind]++;
  if (isInternalLoggingEnabled()) {
    hub.captureLog('warn', `${results.length} alert notification(s): ${byKind.triggered} triggered, ${byKind.renotify} renotify, ${byKind.resolved} resolved`, {
      alertCount: results.length,
      triggeredCount: byKind.triggered,
      renotifyCount: byKind.renotify,
      resolvedCount: byKind.resolved,
      checksFailingCount: byKind.checks_failing,
      alertRuleIds: results.map((a) => a.rule_id),
      checkDuration_ms: durationMs,
    });
  }

  const queued = await enqueueAlertResults(results, (name) => createQueue<AlertNotificationJobData>(name));
  if (isInternalLoggingEnabled()) {
    hub.captureLog(queued === results.length ? 'info' : 'error', `${queued} of ${results.length} alert notification(s) queued`, {
      queuedCount: queued,
      alertCount: results.length,
    });
  }
  if (queued < results.length) throw new Error(`The queue refused ${results.length - queued} of ${results.length} alert notification(s)`);
}

/** A failed run is logged and never ends the worker. */
export function logAlertCheckFailure(error: unknown): void {
  console.error('Error checking alerts:', error);
  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Failed to check alert rules: ${error instanceof Error ? error.message : String(error)}`, {
      error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
    });
  }
}
