import { alertsService } from '../../modules/alerts/index.js';
import { notificationsService } from '../../modules/notifications/index.js';
import { notificationChannelsService } from '../../modules/notification-channels/index.js';
import {
  resolveChannelsForEvent,
  resolveFallbackEmails,
  toDeliveryTargets,
  destinationTag,
  type ResolvedRouting,
} from '../../modules/notification-channels/resolver.js';
import { notifyOnCallTargets, notifyMessagingTargets, hostOf } from '../../modules/notification-channels/dispatch.js';
import { sql } from 'kysely';
import { db } from '../../database/connection.js';
import nodemailer, { type Transporter, type TransportOptions } from 'nodemailer';
import { instrumentTransport, type DestinationTag } from '../../lib/email-status.js';
import { config } from '../../config/index.js';
import {
  generateAlertEmail,
  generateMetricAlertEmail,
  generateSigmaDetectionEmail,
  getFrontendUrl,
} from '../../lib/email-templates.js';
import { webhookDispatcher, buildEnvelope } from '../../modules/webhooks/index.js';
import type { MetricAlertInstancePayload, NotificationChannel, Severity, WebhookEnvelope } from '@logtide/shared';
import type { ChannelMessage } from '../../modules/webhooks/index.js';
import { formatMetricValue, ruleAuthor } from '@logtide/shared';
import {
  alertGroupKeyId,
  alertInstanceName,
  alertLabelsText,
  alertValueText,
  alertWindowText,
} from '../../lib/metric-alert-text.js';
import type {
  AlertNotificationData,
  AlertResolvedNotificationData,
} from '../../modules/alerts/types.js';
import { noticeArrived } from '../../modules/alerts/pending-notices.js';
import { restrictedIncident, restrictedNotice, type IncidentRefs } from '../../modules/incidents/outgoing.js';
import { generateRestrictedIncidentEmail } from '../../lib/email-templates.js';

export type {
  AlertNotificationData,
  AlertNotificationJobData,
  AlertResolvedNotificationData,
} from '../../modules/alerts/types.js';

/*
 * Jobs on the `alert-notifications` queue:
 * - `kind: 'triggered' | 'renotify'` (alert rules, 1.6): in-app for every
 *   member, email and webhook destinations (rule channels, else the org
 *   defaults for `alert`, else an email to the owners and admins when SMTP
 *   is configured), webhook `alert.triggered`.
 * - `kind: 'resolved'`: only webhook `alert.resolved` to the same
 *   destinations; no email, no in-app, no history row.
 * - `event_type: 'sigma'`: the same with the `sigma` defaults, plus an email to
 *   the addresses set on the rule itself.
 * - no `kind` (Sigma detections, jobs left by a pre-1.6 worker): processed as
 *   before, triggered copy, rule channels only, markAsNotified only when
 *   historyId is set.
 * Messages about rules that cannot be evaluated have their own queue, see alert-checks.ts.
 * Dispatch is on `job.data`, never on `job.name` (graphile reports the queue
 * name as the job name).
 */

// Create email transporter (reused across notifications)
let emailTransporter: Transporter | null = null;

function getEmailTransporter() {
  if (!emailTransporter) {
    // Check if SMTP is configured
    if (!config.SMTP_HOST) {
      console.warn('SMTP not configured - email notifications disabled');
      return null;
    }

    const transportOpts: Record<string, unknown> = {
      host: config.SMTP_HOST,
      port: config.SMTP_PORT || 587,
      secure: config.SMTP_SECURE || false, // true for 465, false for other ports
    };
    if (config.SMTP_USER && config.SMTP_PASS) {
      transportOpts.auth = {
        user: config.SMTP_USER,
        pass: config.SMTP_PASS,
      };
    }

    emailTransporter = instrumentTransport(nodemailer.createTransport(transportOpts as TransportOptions));

    console.log(`Email transporter configured: ${config.SMTP_HOST}:${config.SMTP_PORT}`);
  }

  return emailTransporter;
}

/** Sends one email with the shared transport. */
export async function sendAlertMail(mail: { to: string[]; subject: string; text: string; html: string }): Promise<void> {
  const transporter = getEmailTransporter();
  if (!transporter) throw new Error('Email transporter not configured');
  await transporter.sendMail({
    ...mail,
    from: `"LogTide" <${config.SMTP_FROM || config.SMTP_USER}>`,
    to: mail.to.join(', '),
  });
}

function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}

function formatMinutes(minutes: number): string {
  return `${formatNumber(minutes)} minute${minutes === 1 ? '' : 's'}`;
}

/** "web-1 cpu at 95% (above 90%)" pieces of a metric alert instance. */
function metricCopy(metric: MetricAlertInstancePayload): { labels: string; value: string; threshold: string; window: string } {
  return {
    labels: alertLabelsText(metric.labels),
    value: alertValueText(metric),
    threshold: formatMetricValue(metric.threshold, metric.unit, metric.source),
    window: alertWindowText(metric),
  };
}

/** Rule name plus the group labels of a metric instance. */
function instanceName(ruleName: string, metric: MetricAlertInstancePayload | undefined): string {
  return alertInstanceName(ruleName, metric?.labels);
}

/** Path of the Analyze page on the window of a span alert, null for the other rules. */
function analyzePath(metric: MetricAlertInstancePayload | undefined): string | null {
  return metric?.span ? `/dashboard/traces/analyze?${metric.span.analyze_query}` : null;
}

function alertLink(
  incidentId: string | null | undefined,
  metric: MetricAlertInstancePayload | undefined,
  sigmaRuleId?: string
): string {
  const frontendUrl = getFrontendUrl();
  const analyze = analyzePath(metric);
  if (analyze) return `${frontendUrl}${analyze}`;
  if (sigmaRuleId) return `${frontendUrl}/dashboard/security/rules/${sigmaRuleId}`;
  return incidentId ? `${frontendUrl}/dashboard/incidents/${incidentId}` : `${frontendUrl}/dashboard/alerts`;
}

export async function processAlertNotification(job: {
  data: AlertNotificationData | AlertResolvedNotificationData;
}): Promise<void> {
  const data = job.data;
  if (await noticeArrived(data)) {
    console.log(`Alert notification already sent: ${data.rule_name}`);
    return;
  }
  if (data.kind === 'resolved') {
    await processResolvedNotification(data);
    return;
  }
  await processFiringNotification(data);
}

/**
 * Destinations of an alert job through the shared resolver: the rule's
 * enabled channels, else the organization defaults for the event type, else
 * (SMTP configured) an email to the owners and admins (`fallback`). Sigma
 * jobs (event_type 'sigma') read the sigma rule channels and the 'sigma' org
 * defaults. Jobs without `kind` (pre-1.6) keep rule channels only: no
 * defaults, no fallback.
 */
export async function resolveAlertChannels(
  data: AlertNotificationData | AlertResolvedNotificationData
): Promise<ResolvedRouting> {
  if (data.kind === 'resolved' && data.channel_ids && data.channel_ids.length > 0) {
    return resolveChannelsForEvent({
      organizationId: data.organization_id,
      eventType: 'alert',
      explicitChannelIds: data.channel_ids,
    });
  }
  const isSigma = 'event_type' in data && data.event_type === 'sigma';
  const ruleChannels = isSigma
    ? await notificationChannelsService.getSigmaRuleChannels(data.rule_id, data.organization_id)
    : await notificationChannelsService.getAlertRuleChannels(data.rule_id, data.organization_id);
  if (data.kind === undefined) {
    const channels = ruleChannels.filter((c) => c.enabled);
    return { channels, source: channels.length > 0 ? 'explicit' : 'none', fallback: null };
  }
  return resolveChannelsForEvent({
    organizationId: data.organization_id,
    eventType: isSigma ? 'sigma' : 'alert',
    explicitChannels: ruleChannels,
  });
}

function pagerDutySummary(data: Record<string, unknown>, resolved: boolean): string {
  const name = String(data.alert_name ?? 'Alert');
  if (resolved) {
    const m = data.metric as MetricAlertInstancePayload | undefined;
    return `Alert resolved${m?.reason === 'no_data' ? ' (no data)' : ''}: ${instanceName(name, m)}`;
  }
  const prefix = data.renotify ? 'Alert still firing' : 'Alert triggered';
  const metric = data.metric as MetricAlertInstancePayload | undefined;
  if (metric) {
    const c = metricCopy(metric);
    return `${prefix}: ${instanceName(name, metric)} (${metric.source} ${c.value}, ${metric.condition} ${c.threshold})`;
  }
  const bm = data.baseline_metadata as { deviation_ratio?: number } | null | undefined;
  if (bm && typeof bm.deviation_ratio === 'number') {
    return `${prefix}: ${name} (${formatNumber(bm.deviation_ratio)}x above baseline)`;
  }
  return `${prefix}: ${name} (${formatNumber(Number(data.log_count ?? 0))} logs, threshold ${formatNumber(Number(data.threshold ?? 0))})`;
}

/** The short text of an alert or detection envelope for the messaging channels. */
function alertMessage(
  envelope: WebhookEnvelope,
  ids: { ruleId: string; sigmaLevel?: Severity }
): ChannelMessage {
  const data = envelope.data as Record<string, unknown>;
  const resolved = envelope.type === 'alert.resolved';
  const sigma = typeof data.alert_rule_id !== 'string';
  return {
    title: resolved
      ? String(data.title)
      : sigma
        ? `Detection: ${String(data.alert_name).replace(/^\[Sigma\]\s*/, '')}`
        : pagerDutySummary(data, false),
    body: resolved
      ? String(data.message)
      : [heldText(data.held_notices), data.rule_author ? `Rule by ${String(data.rule_author)}` : null]
          .filter(Boolean)
          .join('\n'),
    severity: sigma ? (ids.sigmaLevel ?? 'medium') : 'high',
    link: typeof data.link === 'string' ? data.link : undefined,
    action: resolved ? 'resolve' : 'trigger',
    dedupKey: alertDedupKey(data, ids.ruleId),
    occurredAt: typeof data.resolved_at === 'string' ? data.resolved_at : undefined,
  };
}

/** "12 more notices were held back since the last one.", null when there were none. */
function heldText(held: unknown): string | null {
  const count = Number(held ?? 0);
  if (!(count > 0)) return null;
  return `${formatNumber(count)} more ${count === 1 ? 'notice was' : 'notices were'} held back since the last one.`;
}

/** One key per rule, and per group of a metric rule, so groups resolve independently. */
function alertDedupKey(data: Record<string, unknown>, ruleId: string): string {
  const groupKey = (data.metric as MetricAlertInstancePayload | undefined)?.group_key;
  return groupKey ? `alert:${ruleId}:${alertGroupKeyId(groupKey)}` : `alert:${ruleId}`;
}

/**
 * The single fan-out of an alert envelope to non-email destinations: webhook
 * channels (dedup by URL, first channel wins for hook attribution, event id
 * `${eventIdPrefix}:${url}`), Telegram, Pushover and ntfy channels, and the
 * on-call channels (PagerDuty, Jira Service Management: alert rule envelopes
 * only: trigger on `alert.triggered`, resolve on `alert.resolved`, dedup key
 * `alert:${alert_rule_id}`). Returns the errors.
 */
export async function dispatchAlertEnvelope(
  envelope: WebhookEnvelope,
  channels: NotificationChannel[],
  ids: { ruleId: string; eventIdPrefix: string; about: IncidentRefs; sigmaLevel?: Severity }
): Promise<string[]> {
  const errors: string[] = [];
  const ruleName = String((envelope.data as { alert_name?: unknown }).alert_name ?? ids.ruleId);
  const targets = toDeliveryTargets(channels.filter((ch) => ch.enabled));
  const webhookTargets = new Map<string, (typeof targets.webhooks)[number]>();
  for (const w of targets.webhooks) {
    if (w.url) webhookTargets.set(w.url, w);
  }

  // Sigma envelopes carry no alert_rule_id (see buildTriggeredEnvelope), so
  // they never page.
  const alertRuleId = (envelope.data as { alert_rule_id?: unknown }).alert_rule_id;
  if (targets.onCall.length > 0 && typeof alertRuleId === 'string') {
    const resolved = envelope.type === 'alert.resolved';
    const data = envelope.data as Record<string, unknown>;
    await notifyOnCallTargets(targets.onCall, {
      organizationId: envelope.organizationId,
      about: ids.about,
      action: resolved ? 'resolve' : 'trigger',
      // One PagerDuty incident per metric instance, so groups resolve independently.
      dedupKey: alertDedupKey(data, alertRuleId),
      eventType: envelope.type,
      summary: pagerDutySummary(data, resolved),
      severity: 'high',
      link: typeof data.link === 'string' ? data.link : undefined,
      details: {
        alert_name: data.alert_name,
        ...(data.alert_type ? { alert_type: data.alert_type } : {}),
        log_count: data.log_count,
        threshold: data.threshold,
        time_window: data.time_window,
        incident_id: data.incident_id ?? null,
        ...(data.metric ? { metric: data.metric } : {}),
      },
      ruleId: ids.ruleId,
    });
  }

  if (targets.messaging.length > 0) {
    await notifyMessagingTargets(targets.messaging, {
      organizationId: envelope.organizationId,
      eventType: envelope.type,
      eventKey: ids.eventIdPrefix,
      ruleId: ids.ruleId,
      metadata: { ruleName },
      about: ids.about,
      message: alertMessage(envelope, ids),
    });
  }

  // Route through the centralized dispatcher (#218): SSRF guard, HMAC signing,
  // retry/backoff, DLQ, delivery logging, and the beforeWebhookDispatch hook
  // (#216) all live in one place.
  for (const [url, target] of webhookTargets) {
    try {
      await webhookDispatcher.enqueue({
        url,
        organizationId: envelope.organizationId,
        eventType: envelope.type,
        eventId: `${ids.eventIdPrefix}:${url}`,
        channelId: target.channelId,
        method: target.method,
        headers: target.headers,
        ruleId: ids.ruleId,
        metadata: { ruleName },
        about: ids.about,
        payload: envelope,
      });
      console.log(`Webhook notification sent: ${ruleName} -> ${hostOf(url)}`);
    } catch (error) {
      const errMsg = `Webhook failed (${hostOf(url)}): ${error instanceof Error ? error.message : 'Unknown error'}`;
      console.error(errMsg);
      errors.push(errMsg);
    }
  }

  if (webhookTargets.size === 0) {
    console.log(`No webhook configured for: ${ruleName}`);
  }

  return errors;
}

/**
 * The addresses set on a Sigma rule itself, on top of its channels, without
 * the ones already written to and without the accounts that were disabled.
 */
async function ownRecipients(data: AlertNotificationData, already: Set<string>): Promise<string[]> {
  if (data.event_type !== 'sigma' || data.kind === undefined) return [];
  const known = new Set([...already].map((email) => email.toLowerCase()));
  const own = new Map<string, string>();
  for (const raw of data.email_recipients ?? []) {
    const email = raw.trim();
    if (email && !known.has(email.toLowerCase())) own.set(email.toLowerCase(), email);
  }
  if (own.size === 0) return [];
  const disabled = await db
    .selectFrom('users')
    .select('email')
    .where('disabled', '=', true)
    .where(sql<boolean>`lower(email) = ANY(${[...own.keys()]}::text[])`)
    .execute();
  for (const { email } of disabled) own.delete(email.toLowerCase());
  return [...own.values()];
}

/** The incidents a notice of a rule is about, for the TLP label. */
function incidentsBehind(data: AlertNotificationData | AlertResolvedNotificationData): IncidentRefs {
  const known = data.kind === 'resolved' ? (data.about_incident_id ?? data.incident_id) : data.incident_id;
  if (data.kind !== 'resolved' && data.event_type === 'sigma') {
    return { detectionIds: data.detection_ids ?? [], ...(known && { incidentIds: [known] }) };
  }
  return { alertRuleId: data.rule_id, ...(known && { incidentIds: [known] }) };
}

async function processFiringNotification(data: AlertNotificationData) {
  console.log(`Processing alert notification: ${data.rule_name}`);

  const errors: string[] = [];

  try {
    // Get organization details
    const org = await db
      .selectFrom('organizations')
      .select(['name'])
      .where('id', '=', data.organization_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    // Queued before the organization was deleted: nobody is left to tell.
    if (!org) return;

    // Get project name if applicable
    let projectName: string | null = null;
    if (data.project_id) {
      const project = await db
        .selectFrom('projects')
        .select(['name'])
        .where('id', '=', data.project_id)
        .where('organization_id', '=', data.organization_id)
        .executeTakeFirst();
      projectName = project?.name || null;
    }

    // STEP 1: Create in-app notifications for organization members
    try {
      if (!data.own_recipients_only) {
        await createInAppNotifications(data, projectName);
        console.log(`In-app notifications created: ${data.rule_name}`);
      }
    } catch (error) {
      const errMsg = `In-app notification failed: ${error instanceof Error ? error.message : 'Unknown error'}`;
      console.error(errMsg);
      errors.push(errMsg);
    }

    // STEP 2: Destinations (rule channels, else org defaults for alert rules)
    const routing: ResolvedRouting = data.own_recipients_only
      ? { channels: [], source: 'none', fallback: null }
      : await resolveAlertChannels(data);
    const channels = routing.channels;

    // STEP 3: Email recipients: email channels, or (nothing resolved and SMTP
    // configured) the owners and admins, never every member. The addresses
    // of a Sigma rule itself get an email of their own: who is on one list is
    // not shown to the other, and one bad address does not stop the rest.
    const emailRecipients = new Set<string>(
      routing.fallback
        ? await resolveFallbackEmails(data.organization_id)
        : toDeliveryTargets(channels).emailRecipients
    );

    const own = await ownRecipients(data, emailRecipients);

    // STEP 4: Send emails if there are recipients
    for (const recipients of [[...emailRecipients], own]) {
      if (recipients.length === 0) continue;
      try {
        await sendEmailNotification({
          ...data,
          email_recipients: recipients,
          organizationName: org?.name,
          projectName,
        }, destinationTag(channels, recipients));
        console.log(`Email notifications sent: ${data.rule_name} (${recipients.length} recipients)`);
      } catch (error) {
        const errMsg = `Email failed: ${error instanceof Error ? error.message : 'Unknown error'}`;
        console.error(errMsg);
        errors.push(errMsg);
      }
    }
    if (emailRecipients.size === 0 && own.length === 0) {
      console.log(`No email recipients configured for: ${data.rule_name}`);
    }

    // STEP 5: Webhook alert.triggered to every webhook destination
    errors.push(
      ...(await dispatchAlertEnvelope(buildTriggeredEnvelope(data), channels, {
        ruleId: data.rule_id,
        sigmaLevel: ruleLevel(data.rule_level),
        eventIdPrefix: data.historyId || data.rule_id,
        about: incidentsBehind(data),
      }))
    );

    // Mark as notified (with errors if any) - skip for Sigma rules (no history entry)
    if (data.historyId) {
      if (errors.length > 0) {
        await alertsService.markAsNotified(data.historyId, errors.join('; '));
      } else {
        await alertsService.markAsNotified(data.historyId);
      }
    }

    console.log(`Alert notification processed: ${data.rule_name}`);
  } catch (error) {
    console.error(`Failed to process alert notification: ${data.rule_name}`, error);
    if (data.historyId) {
      await alertsService.markAsNotified(
        data.historyId,
        error instanceof Error ? error.message : 'Unknown error'
      );
    }
    throw error;
  }
}

async function processResolvedNotification(data: AlertResolvedNotificationData) {
  console.log(`Processing alert resolution: ${data.rule_name}`);

  const { channels } = await resolveAlertChannels(data);

  const durationSeconds = Math.max(
    0,
    Math.round((Date.parse(data.resolved_at) - Date.parse(data.firing_since)) / 1000)
  );
  const duration = formatMinutes(Math.round(durationSeconds / 60));
  const name = instanceName(data.rule_name, data.metric);
  const noData = data.metric?.reason === 'no_data';
  const message =
    data.alert_type === 'rate_of_change'
      ? `${data.rule_name} log volume is back to its baseline after ${duration}`
      : noData
        ? `${name} stopped reporting data and was resolved automatically after ${duration} firing (no data)`
        : `${name} is back to normal after ${duration}`;

  // Wrap in the unified envelope; data matches alertResolvedDataSchema.
  const envelope = buildEnvelope({
    type: 'alert.resolved',
    organizationId: data.organization_id,
    projectId: data.project_id ?? null,
    data: {
      alert_rule_id: data.rule_id,
      alert_name: data.rule_name,
      alert_type: data.alert_type,
      title: noData ? `Alert resolved (no data): ${name}` : `Alert resolved: ${name}`,
      message,
      log_count: data.log_count,
      threshold: data.threshold,
      time_window: data.time_window,
      firing_since: data.firing_since,
      resolved_at: data.resolved_at,
      duration_seconds: durationSeconds,
      incident_id: data.incident_id,
      link: alertLink(data.incident_id, data.metric),
      ...(data.metric ? { metric: data.metric } : {}),
    },
  });

  const groupSuffix = data.metric?.group_key ? `:${alertGroupKeyId(data.metric.group_key)}` : '';
  const errors = await dispatchAlertEnvelope(envelope, channels, {
    ruleId: data.rule_id,
    eventIdPrefix: `${data.rule_id}:${data.firing_since}${groupSuffix}:resolved`,
    about: incidentsBehind(data),
  });
  if (errors.length > 0) {
    console.error(`Alert resolution partially failed: ${data.rule_name}: ${errors.join('; ')}`);
  }

  console.log(`Alert resolution processed: ${data.rule_name}`);
}

/** A Sigma level as a severity, medium when it is missing or unknown. */
function ruleLevel(level: string | undefined): Severity {
  return ['critical', 'high', 'medium', 'low', 'informational'].includes(level ?? '')
    ? (level as Severity)
    : 'medium';
}

function minutesSince(iso: string | undefined): number | null {
  if (!iso) return null;
  const since = Date.parse(iso);
  if (Number.isNaN(since)) return null;
  return Math.max(0, Math.round((Date.now() - since) / 60_000));
}

function buildTriggeredEnvelope(data: AlertNotificationData): WebhookEnvelope {
  // Both plain threshold and anomaly (rate-of-change) alerts use type
  // 'alert.triggered'; anomaly is distinguished by data.baseline_metadata
  // !== null. organization_id/project_id live on the envelope.
  // Sigma detections have no alert rule and no resolve path: no lifecycle
  // block, so the envelope carries no alert_rule_id and never pages.
  const lifecycle =
    data.kind !== undefined && data.event_type !== 'sigma'
      ? {
          alert_rule_id: data.rule_id,
          renotify: data.kind === 'renotify',
          ...(data.firing_since ? { firing_since: data.firing_since } : {}),
          incident_id: data.incident_id ?? null,
        }
      : {};

  const author = data.event_type === 'sigma' ? ruleAuthor(data.rule_author) : null;

  return buildEnvelope({
    type: 'alert.triggered',
    organizationId: data.organization_id,
    projectId: data.project_id ?? null,
    data: {
      alert_name: data.rule_name,
      log_count: data.log_count,
      threshold: data.threshold,
      time_window: data.time_window,
      baseline_metadata: data.baseline_metadata || null,
      link: alertLink(data.incident_id, data.metric, data.event_type === 'sigma' ? data.rule_id : undefined),
      ...lifecycle,
      ...(author && { rule_author: author }),
      ...(data.event_type === 'sigma' && data.held_notices ? { held_notices: data.held_notices } : {}),
      ...(data.metric ? { alert_type: data.alert_type ?? 'metric', metric: data.metric } : {}),
    },
  });
}

async function sendEmailNotification(
  data: AlertNotificationData & { organizationName?: string; projectName?: string | null },
  destinations: DestinationTag = {}
) {
  const transporter = getEmailTransporter();

  if (!transporter) {
    throw new Error('Email transporter not configured');
  }

  const held = await restrictedIncident(data.organization_id, incidentsBehind(data));
  if (held) {
    const notice = restrictedNotice(held.incidentId);
    await transporter.sendMail({
      ...destinations,
      from: `"LogTide" <${config.SMTP_FROM || config.SMTP_USER}>`,
      to: data.email_recipients.join(', '),
      ...generateRestrictedIncidentEmail({
        organizationName: data.organizationName ?? 'your organization',
        message: notice.message,
        url: notice.link,
      }),
    });
    return;
  }

  if (data.event_type === 'sigma') {
    const level = ruleLevel(data.rule_level);
    const title = data.rule_name.replace(/^\[Sigma\]\s*/, '');
    const { html, text } = generateSigmaDetectionEmail({
      ruleTitle: title,
      severity: level,
      service: data.service ?? 'unknown',
      organizationName: data.organizationName ?? 'your organization',
      detectionId: data.rule_id,
      incidentId: data.incident_id ?? null,
      ruleId: data.rule_id,
      ruleAuthor: ruleAuthor(data.rule_author),
      heldNotices: heldText(data.held_notices),
    });
    await transporter.sendMail({
      ...destinations,
      from: `"LogTide" <${config.SMTP_FROM || config.SMTP_USER}>`,
      to: data.email_recipients.join(', '),
      subject: `[Detection] ${title} (${level})`,
      text,
      html,
    });
    console.log(`Email sent to: ${data.email_recipients.join(', ')}`);
    return;
  }

  const isRateOfChange = !!data.baseline_metadata;
  const renotify = data.kind === 'renotify';

  if (data.metric) {
    const c = metricCopy(data.metric);
    const name = instanceName(data.rule_name, data.metric);
    const { html, text } = generateMetricAlertEmail({
      ruleName: name,
      source: data.metric.source,
      value: c.value,
      threshold: c.threshold,
      condition: data.metric.condition,
      window: c.window,
      labels: c.labels,
      organizationName: data.organizationName,
      projectName: data.projectName,
      link: alertLink(data.incident_id, data.metric),
    });
    await transporter.sendMail({
      ...destinations,
      from: `"LogTide" <${config.SMTP_FROM || config.SMTP_USER}>`,
      to: data.email_recipients.join(', '),
      subject: renotify
        ? `[Alert] Still firing: ${name} - ${c.value}`
        : `[Alert] ${name} - ${data.metric.source} ${c.value} ${data.metric.condition} ${c.threshold}`,
      text,
      html,
    });
    console.log(`Email sent to: ${data.email_recipients.join(', ')}`);
    return;
  }

  const { html, text } = generateAlertEmail({
    ruleName: data.rule_name,
    logCount: data.log_count,
    threshold: data.threshold,
    timeWindow: data.time_window,
    organizationName: data.organizationName,
    projectName: data.projectName,
    historyId: data.historyId,
    baselineMetadata: data.baseline_metadata,
  });

  let subject: string;
  if (isRateOfChange) {
    const ratio = formatNumber(data.baseline_metadata!.deviation_ratio);
    subject = renotify
      ? `[Anomaly] Still active: ${data.rule_name} - ${ratio}x above baseline`
      : `[Anomaly] ${data.rule_name} - ${ratio}x above baseline`;
  } else {
    const count = formatNumber(data.log_count);
    subject = renotify
      ? `[Alert] Still firing: ${data.rule_name} - ${count} logs`
      : `[Alert] ${data.rule_name} - ${count} logs exceeded threshold`;
  }

  await transporter.sendMail({
      ...destinations,
    from: `"LogTide" <${config.SMTP_FROM || config.SMTP_USER}>`,
    to: data.email_recipients.join(', '),
    subject,
    text,
    html,
  });

  console.log(`Email sent to: ${data.email_recipients.join(', ')}`);
}

function inAppCopy(data: AlertNotificationData, projectName: string | null): { title: string; message: string } {
  const renotify = data.kind === 'renotify';
  const projectSuffix = projectName ? ` for project ${projectName}` : '';
  const firingMinutes = renotify ? minutesSince(data.firing_since) : null;
  const firingFor = firingMinutes !== null ? `, firing for ${formatMinutes(firingMinutes)}` : '';

  if (data.metric) {
    const c = metricCopy(data.metric);
    const name = instanceName(data.rule_name, data.metric);
    return {
      title: renotify ? `Alert still firing: ${name}` : `Alert triggered: ${name}`,
      message:
        `${data.metric.source} is ${c.value}, ${data.metric.condition} the threshold of ${c.threshold} ` +
        `${c.window}${projectSuffix}${firingFor}.`,
    };
  }

  if (data.baseline_metadata) {
    const bm = data.baseline_metadata;
    return {
      title: renotify ? `Anomaly still active: ${data.rule_name}` : `Anomaly detected: ${data.rule_name}`,
      message:
        `Log volume is ${formatNumber(bm.deviation_ratio)}x above baseline ` +
        `(${formatNumber(Math.round(bm.current_value))} vs ${formatNumber(Math.round(bm.baseline_value))} logs/hr)` +
        `${projectSuffix}${firingFor}.`,
    };
  }

  const held = data.event_type === 'sigma' ? heldText(data.held_notices) : null;
  return {
    title: renotify ? `Alert still firing: ${data.rule_name}` : `Alert triggered: ${data.rule_name}`,
    message:
      `${formatNumber(data.log_count)} logs exceeded threshold of ${formatNumber(data.threshold)} ` +
      `in ${formatNumber(data.time_window)} minutes${projectSuffix}${firingFor}.` +
      (held ? ` ${held}` : ''),
  };
}

async function createInAppNotifications(data: AlertNotificationData, projectName: string | null) {
  // Get all members of the organization
  const members = await db
    .selectFrom('organization_members')
    .select(['user_id'])
    .where('organization_id', '=', data.organization_id)
    .execute();

  if (members.length === 0) {
    console.log(`No members found for organization: ${data.organization_id}`);
    return;
  }

  const copy = inAppCopy(data, projectName);
  const message = copy.message;
  // notifications.title is VARCHAR(255).
  const title = copy.title.length <= 255 ? copy.title : `${copy.title.slice(0, 252)}...`;
  const link = analyzePath(data.metric);

  // Create notification for each member
  const notificationPromises = members.map((member) =>
    notificationsService.createNotification({
      userId: member.user_id,
      type: 'alert',
      title,
      message,
      organizationId: data.organization_id,
      projectId: data.project_id || undefined,
      metadata: {
        alertRuleId: data.rule_id,
        historyId: data.historyId,
        logCount: data.log_count,
        threshold: data.threshold,
        timeWindow: data.time_window,
        kind: data.kind ?? 'triggered',
        incidentId: data.incident_id ?? null,
        ...(data.metric ? { metric: data.metric } : {}),
        // The app opens this path on click.
        ...(link ? { link } : {}),
      },
    })
  );

  await Promise.all(notificationPromises);

  console.log(`Created ${members.length} in-app notification(s) for alert: ${data.rule_name}`);
}
