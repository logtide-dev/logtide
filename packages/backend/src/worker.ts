import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { context } from '@logtide/shared/context';
import { createWorker, startQueueWorkers, shutdownQueueSystem, getQueueBackend } from './queue/connection.js';
import { loadExternalHooks } from './hooks/index.js';
import { loadExtensionModules, startExtensionJobs, initExtensions } from './extensions/index.js';
import { processAlertNotification, type AlertNotificationJobData } from './queue/jobs/alert-notification.js';
import { logAlertCheckFailure, queueAlertResults, singleFlight } from './queue/jobs/alert-pass.js';
import { processSignIns, type SignInBatch } from './modules/siem/detectors/travel/service.js';
import { cleanTravelData } from './modules/siem/detectors/travel/retention.js';
import { SIGN_IN_QUEUE } from './modules/siem/detectors/trigger.js';
import { runVolumePass } from './modules/siem/detectors/volume/job.js';
import { processSigmaDetection, type SigmaDetectionData } from './queue/jobs/sigma-detection.js';
import { processIncidentAutoGrouping } from './queue/jobs/incident-autogrouping.js';
import { processInvitationEmail, type InvitationEmailData } from './queue/jobs/invitation-email.js';
import { processIncidentNotification, type IncidentNotificationJob } from './queue/jobs/incident-notification.js';
import { processExceptionParsing, type ExceptionParsingJobData } from './queue/jobs/exception-parsing.js';
import { processErrorNotification, type ErrorNotificationJobData } from './queue/jobs/error-notification.js';
import { processMonitorNotification, type MonitorNotificationJob } from './queue/jobs/monitor-notification.js';
import { processStatusSubscriberNotification, type StatusSubscriberJob } from './queue/jobs/monitor-status-subscribers.js';
import { processLogPipeline, type LogPipelineJobData } from './queue/jobs/log-pipeline.js';
import { processDigestGeneration } from './queue/jobs/digest-generation.js';
import type { DigestJobPayload } from './modules/digests/scheduler.js';
import { processWebhookDelivery } from './queue/jobs/webhook-delivery.js';
import { WEBHOOK_DELIVERY_QUEUE, WEBHOOK_RENDERED_QUEUE } from './modules/webhooks/queues.js';
import type { WebhookDeliveryJobData } from './modules/webhooks/types.js';
import { processReceiverEvent, sweepReceiverEvents, type ReceiverEventJobData } from './queue/jobs/receiver-event.js';
import { alertsService } from './modules/alerts/index.js';
import { monitorService } from './modules/monitoring/index.js';
import { maintenanceService } from './modules/maintenances/service.js';
import { enrichmentService } from './modules/siem/enrichment-service.js';
import { retentionService } from './modules/retention/index.js';
import { auditLogService } from './modules/audit-log/index.js';
import { sigmaSyncService } from './modules/sigma/sync-service.js';
import { runSupportRecheck } from './modules/sigma/support-recheck.js';
import { runDueReadiness } from './modules/sigma/logsource/readiness.js';
import { digestScheduler } from './modules/digests/scheduler.js';
import { downloadPrices } from './modules/ai-prices/download.js';
import { recordShippedPrices } from './modules/ai-prices/history.js';
import { processDigestDispatch } from './queue/jobs/digest-dispatch.js';
import { initializeWorkerLogging, shutdownInternalLogging, isInternalLoggingEnabled } from './utils/internal-logger.js';
import { hub } from '@logtide/core';
import { reservoir, reservoirReady } from './database/reservoir.js';
import { db } from './database/connection.js';
import { meteringRecorder } from './modules/metering/index.js';
import { runProjectHealthPass } from './modules/project-health/index.js';
import { runHardwarePass } from './modules/hardware/evaluation.js';
import { hardDeleteProject, purgeDeletedOrganizations } from './modules/organizations/purge.js';
import { backfillMetricSources } from './modules/metrics/sources/backfill.js';
import { HARDWARE_EVALUATION_INTERVAL_MS } from '@logtide/shared';

// Initialize internal logging via @logtide/core hub
await initializeWorkerLogging();

// Wait for reservoir to be ready before processing jobs that need it
await reservoirReady;

await loadExternalHooks();
const extensions = await initExtensions(await loadExtensionModules(), 'worker');

// Initialize enrichment services (downloads GeoLite2 if missing)
await enrichmentService.initialize();

// Create worker for alert notifications
const alertWorker = createWorker<AlertNotificationJobData>('alert-notifications', async (job) => {
  await processAlertNotification(job);
});

// Create worker for Sigma detection
const sigmaWorker = createWorker<SigmaDetectionData>('sigma-detection', async (job) => {
  await processSigmaDetection(job);
});

// Sign-ins for the impossible travel detectors, apart from the Sigma job
const signInWorker = createWorker<SignInBatch>(SIGN_IN_QUEUE, async (job) => {
  await processSignIns(job.data);
});

// Create worker for incident auto-grouping
const autoGroupWorker = createWorker('incident-autogrouping', async (job) => {
  await processIncidentAutoGrouping(job);
});

// Create worker for invitation emails
const invitationWorker = createWorker<InvitationEmailData>('invitation-email', async (job) => {
  await processInvitationEmail(job);
});

// Create worker for incident notifications
const incidentNotificationWorker = createWorker<IncidentNotificationJob>('incident-notifications', async (job) => {
  await processIncidentNotification(job);
});

// Create worker for exception parsing
const exceptionWorker = createWorker<ExceptionParsingJobData>('exception-parsing', async (job) => {
  await processExceptionParsing(job);
});

// Create worker for error notifications
const errorNotificationWorker = createWorker<ErrorNotificationJobData>('error-notifications', async (job) => {
  await processErrorNotification(job);
});

// Create worker for monitor notifications
const monitorNotificationWorker = createWorker<MonitorNotificationJob>('monitor-notifications', async (job) => {
  await processMonitorNotification(job);
});

// Create worker for status page subscriber emails
const statusSubscriberWorker = createWorker<StatusSubscriberJob>('status-subscriber-notifications', async (job) => {
  await processStatusSubscriberNotification(job);
});

// Create worker for log pipeline processing
const pipelineWorker = createWorker<LogPipelineJobData>('log-pipeline', async (job) => {
  await processLogPipeline(job);
});

// Create worker for digest generation
const digestWorker = createWorker<DigestJobPayload>('digest-generation', async (job) => {
  await processDigestGeneration(job);
});
// Hourly dispatch cron scans digest configs and enqueues due digests (#154).
// A single static cron (instead of one per org) keeps config CRUD live on both
// queue backends: graphile-worker cron items cannot change while the runner is up.
const digestDispatchWorker = createWorker<Record<string, never>>('digest-dispatch', async (job) => {
  await processDigestDispatch(job);
});
await digestScheduler.registerDispatchCron();

// Create worker for outbound webhook delivery (#218)
const webhookDeliveryWorker = createWorker<WebhookDeliveryJobData>(WEBHOOK_DELIVERY_QUEUE, async (job) => {
  await processWebhookDelivery(job);
});
const renderedDeliveryWorker = createWorker<WebhookDeliveryJobData>(WEBHOOK_RENDERED_QUEUE, async (job) => {
  await processWebhookDelivery(job);
});

// Create worker for inbound receiver events (#155)
const receiverEventsWorker = createWorker<ReceiverEventJobData>('receiver-events', async (job) => {
  await processReceiverEvent(job);
});

// Receiver events are ingested here, and the buffer is flushed here too: what they count has to be written.
meteringRecorder.start();

// Extension jobs and crons, registered before the runner starts.
const extensionWorkers = await startExtensionJobs(extensions);

// Start workers (required for graphile-worker backend, no-op for BullMQ)
console.log(`[Worker] Using queue backend: ${getQueueBackend()}`);
await startQueueWorkers();

// Print startup banner
try {
  const __workerDirname = path.dirname(fileURLToPath(import.meta.url));
  const banner = readFileSync(path.resolve(__workerDirname, '../ascii.txt'), 'utf-8');
  console.log(banner);
} catch { /* ascii art file missing, skip */ }

const workerPkg = JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json'), 'utf-8'));
console.log(`  LogTide Worker v${workerPkg.version} started\n`);
console.log('[Worker] All workers started');

alertWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Alert notification job completed`, {
      jobId: job.id,
      alertRuleId: job.data?.rule_id,
      logCount: job.data?.log_count,
    });
  }
});

alertWorker.on('failed', (job, err) => {
  console.error(`Job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Alert notification job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      alertRuleId: job?.data?.rule_id,
    });
  }
});

sigmaWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Sigma detection job completed`, {
      jobId: job.id,
      logCount: job.data?.logs?.length,
    });
  }
});

sigmaWorker.on('failed', (job, err) => {
  console.error(`Sigma detection job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Sigma detection job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      logCount: job?.data?.logs?.length,
    });
  }
});

autoGroupWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Incident auto-grouping job completed`, {
      jobId: job.id,
    });
  }
});

autoGroupWorker.on('failed', (job, err) => {
  console.error(`Incident auto-grouping job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Incident auto-grouping job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
    });
  }
});

invitationWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Invitation email job completed`, {
      jobId: job.id,
      email: job.data?.email,
    });
  }
});

invitationWorker.on('failed', (job, err) => {
  console.error(`Invitation email job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Invitation email job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      email: job?.data?.email,
    });
  }
});

incidentNotificationWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Incident notification job completed`, {
      jobId: job.id,
      incidentId: job.data?.incidentId,
    });
  }
});

incidentNotificationWorker.on('failed', (job, err) => {
  console.error(`Incident notification job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Incident notification job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      incidentId: job?.data?.incidentId,
    });
  }
});

exceptionWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Exception parsing job completed`, {
      jobId: job.id,
      logCount: job.data?.logs?.length,
    });
  }
});

exceptionWorker.on('failed', (job, err) => {
  console.error(`Exception parsing job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Exception parsing job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      logCount: job?.data?.logs?.length,
    });
  }
});

errorNotificationWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Error notification job completed`, {
      jobId: job.id,
      exceptionId: job.data?.exceptionId,
      exceptionType: job.data?.exceptionType,
    });
  }
});

errorNotificationWorker.on('failed', (job, err) => {
  console.error(`Error notification job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Error notification job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      exceptionId: job?.data?.exceptionId,
    });
  }
});

monitorNotificationWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Monitor notification job completed`, {
      jobId: job.id,
      monitorId: job.data?.monitorId,
      status: job.data?.status,
    });
  }
});

monitorNotificationWorker.on('failed', (job, err) => {
  console.error(`Monitor notification job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Monitor notification job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      monitorId: job?.data?.monitorId,
    });
  }
});

statusSubscriberWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Status subscriber notification job completed`, {
      jobId: job.id,
      projectId: job.data?.projectId,
      kind: job.data?.kind,
    });
  }
});

statusSubscriberWorker.on('failed', (job, err) => {
  console.error(`Status subscriber notification job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Status subscriber notification job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      projectId: job?.data?.projectId,
    });
  }
});

pipelineWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Log pipeline job completed`, {
      jobId: job.id,
      logCount: job.data?.logs?.length,
    });
  }
});

pipelineWorker.on('failed', (job, err) => {
  console.error(`Log pipeline job ${job?.id} failed:`, err);

  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Log pipeline job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      logCount: job?.data?.logs?.length,
    });
  }
});

digestWorker.on('completed', (job) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('info', `Digest generation job completed`, {
      jobId: job.id,
      organizationId: job.data?.organizationId,
      frequency: job.data?.frequency,
    });
  }
});

digestWorker.on('failed', (job, err) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Digest generation job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      organizationId: job?.data?.organizationId,
      frequency: job?.data?.frequency,
    });
  }
});

digestDispatchWorker.on('failed', (job, err) => {
  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Digest dispatch job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
    });
  }
});

webhookDeliveryWorker.on('failed', (job, err) => {
  console.error(`Webhook delivery job ${job?.id} failed:`, err);
  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Webhook delivery job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      deliveryId: job?.data?.deliveryId,
    });
  }
});

renderedDeliveryWorker.on('failed', (job, err) => {
  console.error(`Webhook delivery job ${job?.id} failed:`, err);
  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Webhook delivery job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      deliveryId: job?.data?.deliveryId,
    });
  }
});

receiverEventsWorker.on('failed', (job, err) => {
  console.error(`Receiver event job ${job?.id} failed:`, err);
  if (isInternalLoggingEnabled()) {
    hub.captureLog('error', `Receiver event job failed: ${err.message}`, {
      error: { name: err.name, message: err.message, stack: err.stack },
      jobId: job?.id,
      eventId: job?.data?.eventId,
    });
  }
});

// Receiver events whose job was lost or found the storage not available.
const sweepReceivers = singleFlight('Receiver event sweep', () =>
  context.runAsSystem('cron:receiver-events', async () => {
    try {
      await sweepReceiverEvents();
    } catch (error) {
      console.error('[Worker] Receiver event sweep failed:', error);
    }
  })
);
setInterval(sweepReceivers, 30 * 1000);

// Log and metric alert rules, every minute. singleFlight skips a run while the
// previous one is still going (race condition protection).
const checkAlerts = singleFlight('Alert check', () =>
  context.runAsSystem('cron:check-alerts', async () => {
    const startedAt = Date.now();
    try {
      await queueAlertResults(await alertsService.checkAlertRules(), Date.now() - startedAt);
    } catch (error) {
      logAlertCheckFailure(error);
    }
  })
);

setInterval(checkAlerts, 60000);

// Run immediately on start
checkAlerts();

// Span alert rules, on a timer of their own: a slow span query never delays
// the rules above. Notifications are queued rule by rule.
const checkSpanAlerts = singleFlight('Span alert check', () =>
  context.runAsSystem('cron:check-span-alerts', async () => {
    const startedAt = Date.now();
    try {
      await alertsService.checkSpanAlertRules({
        deliver: (results) => queueAlertResults(results, Date.now() - startedAt),
      });
    } catch (error) {
      logAlertCheckFailure(error);
    }
  })
);

setInterval(checkSpanAlerts, 60000);
checkSpanAlerts();

// Lock to prevent overlapping auto-grouping (race condition protection)
let isAutoGrouping = false;

// Schedule incident auto-grouping every 5 minutes
async function runAutoGrouping() {
  await context.runAsSystem('cron:auto-grouping', async () => {
    // Skip if already running
    if (isAutoGrouping) {
      console.warn('Auto-grouping already in progress, skipping...');
      return;
    }

    isAutoGrouping = true;

    try {
      const { createQueue } = await import('./queue/connection.js');
      const autoGroupQueue = createQueue('incident-autogrouping');

      await autoGroupQueue.add('group-incidents', {});

      if (isInternalLoggingEnabled()) {
        hub.captureLog('info', `Incident auto-grouping job scheduled`);
      }
    } catch (error) {
      console.error('Error scheduling auto-grouping:', error);

      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `Failed to schedule auto-grouping: ${(error as Error).message}`, {
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
        });
      }
    } finally {
      isAutoGrouping = false;
    }
  });
}

// Run auto-grouping every 5 minutes
setInterval(runAutoGrouping, 5 * 60 * 1000);

// Run immediately on start (after 10 seconds delay to let system stabilize)
setTimeout(runAutoGrouping, 10000);

// ============================================================================
// Enrichment Databases Update (GeoLite2 + IPsum daily, NetAPI honeypot list hourly)
// ============================================================================

async function updateEnrichmentDatabases() {
  await context.runAsSystem('cron:enrichment-update', async () => {
    try {
      const results = await enrichmentService.updateDatabasesIfNeeded();

      if (results.geoLite2) {
        console.log('[Worker] GeoLite2 database updated');
        if (isInternalLoggingEnabled()) {
          hub.captureLog('info', 'GeoLite2 database updated successfully');
        }
      }

      if (results.ipsum) {
        console.log('[Worker] IPsum database updated');
        if (isInternalLoggingEnabled()) {
          hub.captureLog('info', 'IPsum database updated successfully');
        }
      }

      if (results.netapi) {
        console.log('[Worker] NetAPI honeypot list checked');
      }
    } catch (error) {
      console.error('Error updating enrichment databases:', error);
      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `Failed to update databases: ${(error as Error).message}`, {
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
        });
      }
    }
  });
}

// Check every hour: each source decides whether it is due (GeoLite2 and IPsum after
// 24 hours, the NetAPI honeypot list every hour with a conditional request)
setInterval(updateEnrichmentDatabases, 60 * 60 * 1000);

// Check for updates on start (after 30 seconds delay)
setTimeout(updateEnrichmentDatabases, 30000);

// ============================================================================
// AI model prices (daily)
// ============================================================================

async function updateAiPrices() {
  await context.runAsSystem('cron:ai-prices', async () => {
    const result = await downloadPrices();
    if (result.status === 'failed') {
      console.warn('[Worker] AI prices not updated, the previous ones stay:', result.reason);
    } else if (result.status === 'ok' && result.changed > 0) {
      console.log(`[Worker] AI prices updated: ${result.changed} changed`);
    }
  });
}

// The prices of this release join the history, download or not.
context
  .runAsSystem('cron:ai-prices', () => recordShippedPrices())
  .catch((error) => console.warn('[Worker] AI prices not recorded:', (error as Error).message));
setInterval(updateAiPrices, 24 * 60 * 60 * 1000);
setTimeout(updateAiPrices, 60000);

// ============================================================================
// Log Retention Cleanup (Daily at 2 AM)
// ============================================================================

let isRunningRetentionCleanup = false;

async function runRetentionCleanup() {
  await context.runAsSystem('cron:retention-cleanup', async () => {
    // Skip if already running
    if (isRunningRetentionCleanup) {
      console.warn('Retention cleanup already in progress, skipping...');
      return;
    }

    isRunningRetentionCleanup = true;
    const startTime = Date.now();

    try {
      console.log('[Worker] Starting retention cleanup...');
      const summary = await retentionService.executeRetentionForAllOrganizations();
      const duration = Date.now() - startTime;

      console.log(`[Worker] Retention cleanup completed: ${summary.totalLogsDeleted} logs deleted from ${summary.successfulOrganizations}/${summary.totalOrganizations} orgs in ${duration}ms`);

      if (isInternalLoggingEnabled()) {
        hub.captureLog('info', 'Retention cleanup completed', {
          totalOrganizations: summary.totalOrganizations,
          successfulOrganizations: summary.successfulOrganizations,
          failedOrganizations: summary.failedOrganizations,
          totalLogsDeleted: summary.totalLogsDeleted,
          duration_ms: duration,
        });
      }

      try {
        await cleanTravelData();
      } catch (error) {
        console.error('[Worker] Retention of sign-in data failed:', error);
      }

      // Log any failures
      for (const result of summary.results.filter(r => r.error)) {
        console.error(`Retention failed for org ${result.organizationName}: ${result.error}`);
        if (isInternalLoggingEnabled()) {
          hub.captureLog('error', `Retention failed for org ${result.organizationName}`, {
            organizationId: result.organizationId,
            organizationName: result.organizationName,
            error: result.error,
          });
        }
      }

      const auditSummary = await retentionService.executeAuditRetentionForAllOrganizations();
      console.log(`[Worker] Audit retention: ${auditSummary.totalEntriesDeleted} entries deleted across ${auditSummary.totalOrganizations} orgs`);
      if (auditSummary.totalEntriesDeleted > 0) {
        await auditLogService.record({
          action: 'data.deleted',
          organizationId: null,
          target: { type: 'audit_log', id: null },
          metadata: { scope: 'audit_retention', entriesDeleted: auditSummary.totalEntriesDeleted },
        });
      }
      if (isInternalLoggingEnabled()) {
        hub.captureLog('info', 'Audit retention cleanup completed', {
          totalOrganizations: auditSummary.totalOrganizations,
          totalEntriesDeleted: auditSummary.totalEntriesDeleted,
        });
      }
    } catch (error) {
      console.error('Retention cleanup failed:', error);

      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `Retention cleanup failed: ${(error as Error).message}`, {
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
        });
      }
    } finally {
      isRunningRetentionCleanup = false;
    }
  });
}

// Calculate milliseconds until next 2 AM
function getMillisecondsUntil2AM(): number {
  const now = new Date();
  const next2AM = new Date(now);
  next2AM.setHours(2, 0, 0, 0);

  // If it's already past 2 AM today, schedule for tomorrow
  if (now.getTime() > next2AM.getTime()) {
    next2AM.setDate(next2AM.getDate() + 1);
  }

  return next2AM.getTime() - now.getTime();
}

// Schedule daily run at 2 AM
function scheduleNextRetentionCleanup() {
  const msUntilNext = getMillisecondsUntil2AM();
  const nextRunTime = new Date(Date.now() + msUntilNext);

  console.log(`[Worker] Next retention cleanup scheduled for ${nextRunTime.toLocaleString()}`);

  setTimeout(() => {
    runRetentionCleanup();
    // Schedule next run (24 hours later)
    scheduleNextRetentionCleanup();
  }, msUntilNext);
}

// Start scheduling
scheduleNextRetentionCleanup();

// Also run on startup (after 2 minutes delay to let system stabilize)
setTimeout(runRetentionCleanup, 2 * 60 * 1000);

// ============================================================================
// SigmaHQ Daily Sync (Daily at 2:30 AM - 30 min after retention cleanup)
// ============================================================================

let isSyncingSigmaRules = false;

async function syncSigmaRules() {
  await context.runAsSystem('cron:sigma-sync', async () => {
    if (isSyncingSigmaRules) {
      console.warn('[Worker] SigmaHQ sync already in progress, skipping...');
      return;
    }

    isSyncingSigmaRules = true;

    try {
      const orgs = await db
        .selectFrom('sigma_rules')
        .innerJoin('organizations', 'organizations.id', 'sigma_rules.organization_id')
        .select('sigma_rules.organization_id')
        .distinct()
        .where('sigma_rules.sigmahq_path', 'is not', null)
        // A deleted organization waits for its purge; nothing is added to it.
        .where('organizations.deleted_at', 'is', null)
        .execute();

      if (orgs.length === 0) {
        console.log('[Worker] No organizations with SigmaHQ rules, skipping sync');
        return;
      }

      console.log(`[Worker] Starting SigmaHQ sync for ${orgs.length} organization(s)`);

      for (const org of orgs) {
        try {
          // Only re-sync the rules this org already imported, to refresh their
          // detection content/commit from upstream. Do NOT fetch the whole
          // SigmaHQ catalog (that path imports and enables thousands of new
          // rules), and do NOT auto-create alert rules: Sigma rules are
          // independent from alert rules.
          const existingRules = await db
            .selectFrom('sigma_rules')
            .select('sigmahq_path')
            .where('organization_id', '=', org.organization_id)
            .where('sigmahq_path', 'is not', null)
            .execute();
          const rulePaths = existingRules
            .map((r) => r.sigmahq_path)
            .filter((p): p is string => Boolean(p));

          if (rulePaths.length === 0) {
            continue;
          }

          const result = await sigmaSyncService.syncFromSigmaHQ({
            organizationId: org.organization_id,
            selection: { rules: rulePaths },
            autoCreateAlerts: false,
            onLimitExceeded: 'skip-new',
          });

          console.log(`[Worker] SigmaHQ sync for org ${org.organization_id}: ${result.imported} imported, ${result.skipped} skipped, ${result.failed} failed`);

          if (isInternalLoggingEnabled()) {
            hub.captureLog('info', `SigmaHQ sync completed for org ${org.organization_id}`, {
              organizationId: org.organization_id,
              imported: result.imported,
              skipped: result.skipped,
              failed: result.failed,
            });
          }
        } catch (orgError) {
          console.error(`[Worker] SigmaHQ sync failed for org ${org.organization_id}:`, orgError);

          if (isInternalLoggingEnabled()) {
            hub.captureLog('error', `SigmaHQ sync failed for org ${org.organization_id}: ${(orgError as Error).message}`, {
              organizationId: org.organization_id,
              error: orgError instanceof Error ? { name: orgError.name, message: orgError.message, stack: orgError.stack } : { message: String(orgError) },
            });
          }
        }
      }
    } catch (error) {
      console.error('[Worker] SigmaHQ sync aborted:', error);

      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `SigmaHQ sync aborted: ${(error as Error).message}`, {
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
        });
      }
    } finally {
      isSyncingSigmaRules = false;
    }
  });
}

function scheduleNextSigmaSync() {
  const msUntilNext2AM = getMillisecondsUntil2AM();
  const offsetMs = 30 * 60 * 1000; // +30 minutes → 2:30 AM
  const nextRun = new Date(Date.now() + msUntilNext2AM + offsetMs);

  console.log(`[Worker] Next SigmaHQ sync scheduled for ${nextRun.toLocaleString()}`);

  setTimeout(() => {
    syncSigmaRules();
    scheduleNextSigmaSync();
  }, msUntilNext2AM + offsetMs);
}

scheduleNextSigmaSync();

// ============================================================================
// Sigma support check: rules stored before the check, or before its last change
// ============================================================================

const runSigmaSupportRecheck = singleFlight('Sigma support check', () =>
  context.runAsSystem('cron:sigma-support-check', async () => {
    try {
      const { checked, notices } = await runSupportRecheck();
      if (checked > 0 || notices > 0) {
        console.log(`[Worker] Sigma support check: ${checked} rules checked, ${notices} notices sent`);
      }
    } catch (error) {
      console.error('[Worker] Sigma support check failed, it goes on at the next run:', error);
    }
  })
);

setTimeout(() => void runSigmaSupportRecheck(), 15_000);
setInterval(() => void runSigmaSupportRecheck(), 60 * 60_000);

// "Can it match": projects never computed, a day old, or whose rules or
// mappings changed, one at a time.
const runSigmaReadiness = singleFlight('Sigma readiness', () =>
  context.runAsSystem('cron:sigma-readiness', async () => {
    try {
      await runDueReadiness();
    } catch (error) {
      console.error('[Worker] Sigma readiness failed, it goes on at the next run:', error);
    }
  })
);
setTimeout(() => void runSigmaReadiness(), 60_000);
setInterval(() => void runSigmaReadiness(), 30_000);

// ============================================================================
// Soft-Delete Purge Worker (Daily at 3 AM - 30 min after SigmaHQ sync)
// Hard-deletes projects whose deleted_at is older than the grace window
// (default 30 days). Calls reservoir.purgeProject() to remove logs/spans/metrics
// from every storage backend before removing the projects row from Postgres.
// ============================================================================

const PROJECT_HARD_DELETE_GRACE_DAYS = 30;
let isRunningProjectPurge = false;

async function runProjectHardDeletePurge() {
  await context.runAsSystem('cron:project-purge', async () => {
    if (isRunningProjectPurge) {
      console.warn('[Worker] Project purge already in progress, skipping...');
      return;
    }

    isRunningProjectPurge = true;
    const startTime = Date.now();

    try {
      const cutoff = new Date(Date.now() - PROJECT_HARD_DELETE_GRACE_DAYS * 24 * 60 * 60 * 1000);

      // Projects of a deleted organization go with it (organization purge below).
      const projects = await db
        .selectFrom('projects')
        .innerJoin('organizations', 'organizations.id', 'projects.organization_id')
        .select(['projects.id', 'projects.name', 'projects.organization_id'])
        .where('projects.deleted_at', '<', cutoff)
        .where('organizations.deleted_at', 'is', null)
        .execute();

      if (projects.length === 0) {
        console.log('[Worker] Project purge: no projects past grace window, skipping.');
        return;
      }

      console.log(`[Worker] Project purge: hard-deleting ${projects.length} project(s) past ${PROJECT_HARD_DELETE_GRACE_DAYS}-day grace window...`);

      let succeeded = 0;
      let failed = 0;

      for (const project of projects) {
        try {
          // Reservoir data (logs, spans, metrics) on every storage backend,
          // the rows no cascade reaches, then the projects row (the cascade
          // handles the remaining relational tables: api_keys, alert_rules...)
          const reservoirRecordsDeleted = await hardDeleteProject(project.id);
          console.log(`[Worker] Project purge: reservoir purged ${reservoirRecordsDeleted} records for project ${project.id} (${project.name})`);

          await auditLogService.record({
            action: 'project.hard_delete',
            target: { type: 'project', id: project.id },
            organizationId: project.organization_id,
            metadata: { name: project.name, reservoirRecordsDeleted },
          });

          succeeded++;
        } catch (err) {
          failed++;
          console.error(`[Worker] Project purge: failed to hard-delete project ${project.id} (${project.name}):`, err);
          if (isInternalLoggingEnabled()) {
            hub.captureLog('error', `Project hard-delete failed for ${project.name}`, {
              projectId: project.id,
              error: err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) },
            });
          }
        }
      }

      const duration = Date.now() - startTime;
      console.log(`[Worker] Project purge complete: ${succeeded} deleted, ${failed} failed in ${duration}ms`);

      if (isInternalLoggingEnabled()) {
        hub.captureLog('info', 'Project hard-delete purge completed', {
          total: projects.length, succeeded, failed, duration_ms: duration,
        });
      }
    } catch (error) {
      console.error('[Worker] Project purge failed:', error);
      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `Project purge failed: ${(error as Error).message}`, {
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
        });
      }
    } finally {
      isRunningProjectPurge = false;
    }
  });
}

// Schedule daily at 3 AM (1h after retention cleanup, 30 min after SigmaHQ sync)
function scheduleNextProjectPurge() {
  const now = new Date();
  const next3AM = new Date(now);
  next3AM.setHours(3, 0, 0, 0);
  if (now.getTime() > next3AM.getTime()) {
    next3AM.setDate(next3AM.getDate() + 1);
  }
  const msUntilNext = next3AM.getTime() - now.getTime();
  console.log(`[Worker] Next project purge scheduled for ${next3AM.toLocaleString()}`);
  setTimeout(() => {
    runProjectHardDeletePurge();
    scheduleNextProjectPurge();
  }, msUntilNext);
}

scheduleNextProjectPurge();

// ============================================================================
// Organization Purge Worker (every minute, and at start)
// A deleted organization is gone for every API at once (deleted_at, see
// OrganizationsService.removeOrganization); this removes its data on every
// storage engine, its projects, then its row. It waits a few minutes after the
// delete so the writes accepted just before (ingestion buffers) land first.
// Each step deletes what is left, so a run cut short goes on at the next one.
// ============================================================================

const ORGANIZATION_PURGE_DELAY_MS = 5 * 60 * 1000;
let isRunningOrganizationPurge = false;

async function runOrganizationPurge() {
  if (isRunningOrganizationPurge) return;
  isRunningOrganizationPurge = true;
  try {
    await context.runAsSystem('cron:organization-purge', async () => {
      const startTime = Date.now();
      const { purged, failed } = await purgeDeletedOrganizations(new Date(Date.now() - ORGANIZATION_PURGE_DELAY_MS));
      for (const org of purged) {
        console.log(`[Worker] Organization purge: ${org.organizationId} (${org.name}) removed with ${org.projects} project(s)`);
      }
      for (const f of failed) {
        console.error(`[Worker] Organization purge: failed for ${f.organizationId}, retried next run:`, f.error);
        if (isInternalLoggingEnabled()) {
          hub.captureLog('error', 'Organization purge failed', { organizationId: f.organizationId, error: f.error });
        }
      }
      if (purged.length + failed.length > 0 && isInternalLoggingEnabled()) {
        hub.captureLog('info', 'Organization purge completed', {
          succeeded: purged.length, failed: failed.length, duration_ms: Date.now() - startTime,
        });
      }
    });
  } catch (error) {
    console.error('[Worker] Organization purge failed:', error);
  } finally {
    isRunningOrganizationPurge = false;
  }
}

runOrganizationPurge();
setInterval(runOrganizationPurge, 60 * 1000);

// ============================================================================
// Service Health Monitor Checks (every 30 seconds)
// ============================================================================

let isRunningMonitorChecks = false;

async function runMonitorChecks() {
  await context.runAsSystem('cron:monitor-checks', async () => {
    if (isRunningMonitorChecks) return;
    isRunningMonitorChecks = true;
    try {
      await monitorService.runAllDueChecks();
    } catch (error) {
      console.error('[Worker] Monitor check error:', error);
      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `Monitor check failed: ${(error as Error).message}`, {
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
        });
      }
    } finally {
      isRunningMonitorChecks = false;
    }
  });
}

// Run checks every 30 seconds
setInterval(runMonitorChecks, 30000);
// Run immediately on start
runMonitorChecks();

// Domain expiry lookups on their own: a slow registry must not hold the probes.
// The service skips a run while the previous one is still going.
async function runDomainChecks() {
  await context.runAsSystem('cron:domain-checks', async () => {
    try {
      await monitorService.runDueDomainChecks();
    } catch (error) {
      console.error('[Worker] Domain check error:', error);
      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `Domain check failed: ${(error as Error).message}`);
      }
    }
  });
}

setInterval(runDomainChecks, 30000);
runDomainChecks();

// ============================================================================
// Scheduled Maintenance Transitions (every 60 seconds)
// ============================================================================

let isRunningMaintenanceCheck = false;

async function runMaintenanceTransitions() {
  await context.runAsSystem('cron:maintenance-transitions', async () => {
    if (isRunningMaintenanceCheck) return;
    isRunningMaintenanceCheck = true;
    try {
      await maintenanceService.processMaintenanceTransitions();
    } catch (error) {
      console.error('[Worker] Maintenance transition error:', error);
    } finally {
      isRunningMaintenanceCheck = false;
    }
  });
}

setInterval(runMaintenanceTransitions, 60000);
runMaintenanceTransitions();

// ============================================================================
// Project health checks (every 5 minutes, first run 60s after start)
// ============================================================================

let isRunningProjectHealth = false;

async function runProjectHealth() {
  await context.runAsSystem('cron:project-health', async () => {
    if (isRunningProjectHealth) {
      console.warn('[Worker] Project health pass already in progress, skipping...');
      return;
    }
    isRunningProjectHealth = true;
    try {
      const result = await runProjectHealthPass();
      if (result.opened > 0 || result.resolved > 0) {
        console.log(
          `[Worker] Project health: ${result.evaluated} evaluated, ${result.opened} opened, ${result.resolved} resolved`
        );
      }
    } catch (error) {
      console.error('[Worker] Project health pass failed:', error);
      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `Project health pass failed: ${(error as Error).message}`, {
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
        });
      }
    } finally {
      isRunningProjectHealth = false;
    }
  });
}

setInterval(runProjectHealth, 5 * 60 * 1000);
setTimeout(runProjectHealth, 60 * 1000);

// ============================================================================
// Hardware health evaluation (every 2 minutes, first run 45s after start)
// ============================================================================
// Several workers may run it: each status transition is claimed with a
// compare-and-set on hardware_hosts.status, so nothing is notified twice.

let isRunningHardware = false;

async function runHardware() {
  await context.runAsSystem('cron:hardware-health', async () => {
    if (isRunningHardware) {
      console.warn('[Worker] Hardware health pass already in progress, skipping...');
      return;
    }
    isRunningHardware = true;
    try {
      const result = await runHardwarePass();
      if (result.opened + result.escalated + result.deescalated + result.resolved > 0) {
        console.log(
          `[Worker] Hardware health: ${result.evaluated} evaluated, ${result.opened} opened, ${result.escalated} escalated, ${result.deescalated} de-escalated, ${result.resolved} resolved`
        );
      }
    } catch (error) {
      console.error('[Worker] Hardware health pass failed:', error);
      if (isInternalLoggingEnabled()) {
        hub.captureLog('error', `Hardware health pass failed: ${(error as Error).message}`, {
          error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : { message: String(error) },
        });
      }
    } finally {
      isRunningHardware = false;
    }
  });
}

setInterval(runHardware, HARDWARE_EVALUATION_INTERVAL_MS);
setTimeout(runHardware, 45 * 1000);

// ============================================================================
// Log volume detectors (every minute; a pass works once per 15 minute window)
// ============================================================================

const runVolumeDetectors = singleFlight('Volume detector pass', () =>
  context.runAsSystem('cron:volume-detectors', async () => {
    try {
      await runVolumePass();
    } catch (error) {
      console.error('[Worker] Volume detector pass failed:', error);
    }
  })
);
setInterval(runVolumeDetectors, 60 * 1000);
setTimeout(runVolumeDetectors, 75 * 1000);

// ============================================================================
// Log volume aggregate refresh (every minute)
// ============================================================================
// MongoDB keeps the per-minute log counts behind the explorer histogram and
// count by hand (reservoir engines/mongodb/log-volume.ts); the other engines
// keep theirs in the database and this is a no-op. Several workers may run
// it: the refresh takes a lease lock.

let isRefreshingLogVolume = false;

async function refreshLogVolume() {
  if (isRefreshingLogVolume) return;
  isRefreshingLogVolume = true;
  try {
    await reservoir.refreshLogVolume();
  } catch (error) {
    console.error('[Worker] Log volume refresh failed:', error);
    if (isInternalLoggingEnabled()) {
      hub.captureLog('error', `Log volume refresh failed: ${(error as Error).message}`, {});
    }
  } finally {
    isRefreshingLogVolume = false;
  }
}

setInterval(refreshLogVolume, 60 * 1000);
setTimeout(refreshLogVolume, 15 * 1000);

// ============================================================================
// Hourly span totals refresh (every minute)
// ============================================================================
// Builds the totals behind the span analytics of long ranges. One call does a
// bounded piece; while there is more to build (the history, after an upgrade)
// the next one follows shortly. Several workers may run it.

let isRefreshingSpanTotals = false;

async function refreshSpanTotals() {
  if (isRefreshingSpanTotals) return;
  isRefreshingSpanTotals = true;
  let done = true;
  try {
    done = await reservoir.refreshSpanTotals();
  } catch (error) {
    console.error('[Worker] Span totals refresh failed:', error);
    if (isInternalLoggingEnabled()) {
      hub.captureLog('error', `Span totals refresh failed: ${(error as Error).message}`, {});
    }
  } finally {
    isRefreshingSpanTotals = false;
  }
  if (!done) setTimeout(refreshSpanTotals, 2 * 1000);
}

setInterval(refreshSpanTotals, 60 * 1000);
setTimeout(refreshSpanTotals, 20 * 1000);

// ============================================================================
// Metric sources of the points no backend wrote them for (every minute)
// ============================================================================
// Fills the table behind the host and service pages: the history before 1.9,
// then holes (a backend that died, an older version run for a while). One
// slice at a time with a rest after each; several workers may run it (lease in
// the database). The first run waits for the new backend to be up and
// recording what comes in.

let isFillingMetricSources = false;
let nextMetricSourcesFill: ReturnType<typeof setTimeout> | undefined;

async function fillMetricSources() {
  if (isFillingMetricSources) return;
  isFillingMetricSources = true;
  clearTimeout(nextMetricSourcesFill);
  let next: number | null = 60 * 1000;
  try {
    next = await context.runAsSystem('cron:metric-sources', () => backfillMetricSources());
  } catch (error) {
    console.error('[Worker] Metric sources fill failed, trying again in a minute:', error);
    if (isInternalLoggingEnabled()) {
      hub.captureLog('error', `Metric sources fill failed: ${(error as Error).message}`, {});
    }
  } finally {
    isFillingMetricSources = false;
  }
  if (next !== null) nextMetricSourcesFill = setTimeout(fillMetricSources, next);
}

setInterval(fillMetricSources, 60 * 1000);
setTimeout(fillMetricSources, 2 * 60 * 1000);

// Graceful shutdown
async function gracefulShutdown(signal: string) {
  console.log(`Received ${signal}, shutting down gracefully...`);

  try {
    // Stop accepting new jobs
    await alertWorker.close();
    await Promise.all(extensionWorkers.map((w) => w.close()));
    await sigmaWorker.close();
    await signInWorker.close();
    await autoGroupWorker.close();
    await invitationWorker.close();
    await incidentNotificationWorker.close();
    await exceptionWorker.close();
    await errorNotificationWorker.close();
    await monitorNotificationWorker.close();
    await statusSubscriberWorker.close();
    await pipelineWorker.close();
    await digestWorker.close();
    await digestDispatchWorker.close();
    await webhookDeliveryWorker.close();
    await renderedDeliveryWorker.close();
    await receiverEventsWorker.close();
    console.log('[Worker] Workers closed');

    await meteringRecorder.stop();

    // Close queue system (Redis/PostgreSQL connections)
    await shutdownQueueSystem();
    console.log('[Worker] Queue system closed');

    // Close internal logging
    await shutdownInternalLogging();
    console.log('[Worker] Internal logging closed');

    // Close database pool - CRITICAL: prevents connection leaks
    const { closeDatabase } = await import('./database/connection.js');
    await closeDatabase();
    console.log('[Worker] Database pool closed');

    process.exit(0);
  } catch (error) {
    console.error('Error during shutdown:', error);
    process.exit(1);
  }
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
