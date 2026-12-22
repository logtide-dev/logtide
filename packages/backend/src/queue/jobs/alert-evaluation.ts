import { createHash } from 'node:crypto';
import type { IQueueAdapter } from '../abstractions/types.js';
import type { AlertEvaluationResult, AlertNotificationJobData } from '../../modules/alerts/types.js';

/**
 * Queue job key of one alert notification.
 *
 * One key per notification, never reused, colon-free so it is a valid BullMQ
 * custom job id and behaves the same under graphile-worker (which replaces a
 * pending job with the same key):
 * - `triggered` / `renotify`: `alert-notif-<alert_history id>`
 * - `resolved`: `alert-resolved-<rule id>-<firing since, epoch ms>` (one per
 *   firing episode), plus `-<sha1 of the group key, 16 hex>` for a grouped
 *   metric rule instance (several instances of a rule resolve independently)
 * - messages about failing rules: `alert-<kind>-<time>-<sha1 of the rule ids, 16 hex>`
 */
export function alertNotificationJobKey(result: AlertEvaluationResult): string {
  if ('rules' in result) {
    const about = createHash('sha1').update(result.rules.map((r) => r.id).sort().join()).digest('hex').slice(0, 16);
    return `alert-${result.kind.replace('_', '-')}-${Date.parse(result.at)}-${about}`;
  }
  if (result.kind === 'resolved') {
    const base = `alert-resolved-${result.rule_id}-${Date.parse(result.firing_since)}`;
    const groupKey = result.metric?.group_key;
    return groupKey ? `${base}-${createHash('sha1').update(groupKey).digest('hex').slice(0, 16)}` : base;
  }
  return `alert-notif-${result.historyId}`;
}

/**
 * Messages about rules that cannot be checked have a queue of their own: a worker older
 * than 1.10 does not read it. On `alert-notifications` it would take them for firing
 * alerts and page people on the key of the rule, which nothing closes.
 */
export const ALERT_CHECKS_QUEUE = 'alert-checks';

/** Every result on the queue of its kind. Returns the number of jobs enqueued. */
export async function enqueueAlertResults(
  results: AlertEvaluationResult[],
  createQueue: (name: string) => Pick<IQueueAdapter<AlertNotificationJobData>, 'add'>
): Promise<number> {
  const checks = results.filter((result) => 'rules' in result);
  const alerts = results.filter((result) => !('rules' in result));
  return (
    (alerts.length > 0 ? await enqueueAlertNotifications(alerts, createQueue('alert-notifications')) : 0) +
    (checks.length > 0 ? await enqueueAlertNotifications(checks, createQueue(ALERT_CHECKS_QUEUE)) : 0)
  );
}

/**
 * Enqueue the notifications produced by one evaluation run on `queue`
 * (`alert-notifications` for alerts, see enqueueAlertResults). Only the job key is passed, so the queue
 * cleanup defaults stay in force. The worker dispatches on `job.data.kind`;
 * the job name is informational (graphile reports the queue name instead).
 *
 * A failing `add` is logged and skipped so it never drops the remaining
 * notifications of the run. Returns the number of jobs enqueued.
 */
export async function enqueueAlertNotifications(
  results: AlertEvaluationResult[],
  queue: Pick<IQueueAdapter<AlertNotificationJobData>, 'add'>
): Promise<number> {
  let enqueued = 0;
  for (const result of results) {
    const jobName = 'rules' in result ? 'send-checks' : result.kind === 'resolved' ? 'send-resolved' : 'send-notification';
    try {
      await queue.add(jobName, result, { jobKey: alertNotificationJobKey(result) });
      enqueued++;
    } catch (error) {
      console.error(`[Alerts] Failed to enqueue ${result.kind} notification for rule ${result.rule_id}:`, error);
    }
  }
  return enqueued;
}
