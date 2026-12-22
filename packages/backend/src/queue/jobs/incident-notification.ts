import nodemailer, { type TransportOptions } from 'nodemailer';
import type { IJob } from '../abstractions/types.js';
import { config, isSmtpConfigured } from '../../config/index.js';
import { db } from '../../database/connection.js';
import { notificationsService } from '../../modules/notifications/service.js';
import { notificationChannelsService } from '../../modules/notification-channels/index.js';
import {
  resolveChannelsForEvent,
  resolveFallbackEmails,
  toDeliveryTargets,
  type DeliveryTargets,
} from '../../modules/notification-channels/resolver.js';
import { notifyOnCallTargets, notifyMessagingTargets } from '../../modules/notification-channels/dispatch.js';
import { createQueue } from '../connection.js';
import { generateIncidentEmail, getFrontendUrl } from '../../lib/email-templates.js';
import { webhookDispatcher, buildEnvelope } from '../../modules/webhooks/index.js';
import type { Severity } from '../../database/types.js';
import { incidentRuleAuthors } from '../../modules/sigma/rule-authors.js';

export interface IncidentNotificationJob {
  /** Absent on a new incident. A summary stands for many incidents and has no incidentId. */
  kind?: 'updated' | 'summary';
  /** Tells apart the updates of one incident. */
  noticeId?: string;
  /** Summary only: the incidents to list, most severe first. */
  incidents?: { id: string; title: string; severity: Severity }[];
  incidentId: string | null;
  organizationId: string;
  title: string;
  description: string | null;
  severity: Severity;
  affectedServices: string[] | null;
}

// Create the queue
export const incidentNotificationQueue = createQueue<IncidentNotificationJob>('incident-notifications');

function linkPath(job: IncidentNotificationJob): string {
  return job.incidentId ? `/dashboard/incidents/${job.incidentId}` : '/dashboard/incidents';
}

const WEBHOOK_TYPE = {
  new: 'incident.created',
  updated: 'incident.updated',
  summary: 'channel.notification',
} as const;

const SUBJECT = {
  new: 'Security Incident: ',
  updated: 'Security Incident updated: ',
  summary: '',
} as const;

// Severity labels for display
const severityLabels: Record<Severity, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  informational: 'Informational',
};

/**
 * Create the email transporter
 */
function createTransporter() {
  const opts: Record<string, unknown> = {
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
  };
  if (config.SMTP_USER && config.SMTP_PASS) {
    opts.auth = {
      user: config.SMTP_USER,
      pass: config.SMTP_PASS,
    };
  }
  return nodemailer.createTransport(opts as TransportOptions);
}


/** Host of a URL for logs (never the path, Slack and Discord tokens live there). */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid url';
  }
}

/**
 * Send webhook notification for incident
 */
async function sendIncidentWebhook(
  target: DeliveryTargets['webhooks'][number],
  job: IncidentNotificationJob,
  orgName: string,
  authors: string[]
): Promise<void> {
  const type = WEBHOOK_TYPE[job.kind ?? 'new'];

  // Wrap in the unified envelope (WS3). organization{id,name} object stays in
  // data. event_type/timestamp superseded by envelope.type/occurredAt.
  // No project on incidents, so projectId is null.
  const envelope = buildEnvelope({
    type,
    organizationId: job.organizationId,
    projectId: null,
    data: {
      title: job.title,
      message: job.description || `Security incident: ${job.title}`,
      severity: job.severity,
      organization: {
        id: job.organizationId,
        name: orgName,
      },
      ...(job.incidentId ? { incident_id: job.incidentId, affected_services: job.affectedServices } : {}),
      ...(job.incidents ? { incidents: job.incidents } : {}),
      ...(authors.length > 0 ? { rule_authors: authors } : {}),
      link: `${getFrontendUrl()}${linkPath(job)}`,
    },
  });

  // Route through the centralized dispatcher (#218): SSRF guard, HMAC signing,
  // retry/backoff, DLQ, and delivery logging.
  await webhookDispatcher.enqueue({
    url: target.url,
    channelId: target.channelId,
    method: target.method,
    headers: target.headers,
    organizationId: job.organizationId,
    eventType: type,
    // Without the notice id an update would be folded into one still in flight.
    eventId: [job.incidentId, job.noticeId, target.url].filter(Boolean).join(':'),
    payload: envelope,
  });
}

/**
 * Process incident notification job
 */
export async function processIncidentNotification(job: IJob<IncidentNotificationJob>): Promise<void> {
  const data = job.data;
  console.log(`[IncidentNotification] Processing notification for ${data.incidentId ? `incident ${data.incidentId}` : 'a summary'}`);

  // Get organization details
  const org = await db
    .selectFrom('organizations')
    .select(['id', 'name'])
    .where('id', '=', data.organizationId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();

  if (!org) {
    console.error(`[IncidentNotification] Organization ${data.organizationId} not found`);
    return;
  }

  // The license of the rules asks to keep their authors. Never holds a notice back.
  const authors = await incidentRuleAuthors(
    data.organizationId,
    data.incidentId ? [data.incidentId] : (data.incidents ?? []).map((i) => i.id)
  ).catch((err) => {
    console.error('[IncidentNotification] Could not read the rule authors:', err);
    return [] as string[];
  });
  const by = authors.length > 0 ? `Rule by ${authors.join(', ')}` : '';

  // STEP 1: Resolve destinations with the shared rule: channels attached to the
  // incident, else organization defaults, else the owners and admins email
  // fallback (only when nothing resolved and SMTP is configured).
  const routing = await resolveChannelsForEvent({
    organizationId: data.organizationId,
    eventType: 'incident',
    explicitChannels: data.incidentId ? await notificationChannelsService.getIncidentChannels(data.incidentId) : [],
  });
  const targets = toDeliveryTargets(routing.channels);

  // STEP 2: In-app notifications for organization members
  const shouldNotifyAll = data.severity === 'critical' || data.severity === 'high';

  let membersQuery = db
    .selectFrom('organization_members')
    .innerJoin('users', 'users.id', 'organization_members.user_id')
    .select(['users.id', 'users.email', 'users.name'])
    .where('organization_members.organization_id', '=', data.organizationId);

  if (!shouldNotifyAll) {
    // For medium/low/info, only notify owners and admins
    membersQuery = membersQuery.where('organization_members.role', 'in', ['owner', 'admin']);
  }

  const members = await membersQuery.execute();

  if (members.length === 0) {
    console.log(`[IncidentNotification] No members to notify in-app for org ${data.organizationId}`);
  } else {
    console.log(`[IncidentNotification] Notifying ${members.length} members`);

    const notificationPromises = members.map((member) =>
      notificationsService.createNotification({
        userId: member.id,
        title: data.title,
        message:
          data.kind === undefined
            ? `Security Incident [${severityLabels[data.severity]}]`
            : (data.description ?? `Security Incident [${severityLabels[data.severity]}]`),
        type: 'alert',
        organizationId: data.organizationId,
        metadata: {
          incidentId: data.incidentId,
          severity: data.severity,
          link: linkPath(data),
        },
      }).catch((err) => console.error(`[IncidentNotification] Failed to create notification for ${member.id}:`, err))
    );

    await Promise.all(notificationPromises);
    console.log(`[IncidentNotification] In-app notifications sent`);
  }

  // STEP 3: Email. Email destinations when they resolved; owners and admins
  // only when nothing resolved at all.
  const emailRecipients = routing.fallback
    ? await resolveFallbackEmails(data.organizationId)
    : targets.emailRecipients;

  if (isSmtpConfigured() && emailRecipients.length > 0) {
    const transporter = createTransporter();
    const { html, text } = generateIncidentEmail({
      incidentId: data.incidentId,
      title: data.title,
      description: data.description,
      severity: data.severity,
      affectedServices: data.affectedServices,
      organizationName: org.name,
      kind: data.kind,
      incidents: data.incidents,
      ruleAuthors: authors,
    });

    const emailPromises = emailRecipients.map((email) =>
      transporter.sendMail({
        from: config.SMTP_FROM,
        to: email,
        subject: `[${severityLabels[data.severity]}] ${SUBJECT[data.kind ?? 'new']}${data.title}`,
        html,
        text,
      }).catch((err) => console.error(`[IncidentNotification] Failed to send email to ${email}:`, err))
    );

    await Promise.all(emailPromises);
    console.log(`[IncidentNotification] Emails sent to ${emailRecipients.length} recipients`);
  } else if (!isSmtpConfigured()) {
    console.log(`[IncidentNotification] SMTP not configured, skipping email notifications`);
  }

  // STEP 4: Webhook destinations (Slack, Teams and Discord URLs are formatted by the dispatcher)
  if (targets.webhooks.length > 0) {
    const webhookPromises = targets.webhooks.map((target) =>
      sendIncidentWebhook(target, data, org.name, authors)
        .then(() => console.log(`[IncidentNotification] Webhook sent to ${hostOf(target.url)}`))
        .catch((err) => console.error(`[IncidentNotification] Webhook failed for ${hostOf(target.url)}:`, err))
    );

    await Promise.all(webhookPromises);
    console.log(`[IncidentNotification] Webhooks sent to ${targets.webhooks.length} URLs`);
  }

  // STEP 5: Telegram, Pushover, ntfy
  await notifyMessagingTargets(targets.messaging, {
    organizationId: data.organizationId,
    eventType: 'incident.created',
    eventKey: data.incidentId,
    message: {
      title: data.title,
      body: [data.description || `Security incident: ${data.title}`, by].filter(Boolean).join('\n'),
      severity: data.severity,
      link: `${getFrontendUrl()}/dashboard/incidents/${data.incidentId}`,
      action: 'trigger',
      dedupKey: `incident:${data.incidentId}`,
    },
  });

  // STEP 6: PagerDuty and Jira Service Management
  if (targets.onCall.length > 0) {
    await notifyOnCallTargets(targets.onCall, {
      organizationId: data.organizationId,
      action: 'trigger',
      // An update refreshes the page that is already open.
      dedupKey: data.incidentId ? `incident:${data.incidentId}` : `incidents:${data.organizationId}:${data.noticeId}`,
      eventType: WEBHOOK_TYPE[data.kind ?? 'new'],
      summary: data.title,
      severity: data.severity,
      link: `${getFrontendUrl()}${linkPath(data)}`,
      details: {
        description: data.description,
        affected_services: data.affectedServices,
        organization: org.name,
        ...(by && { rule_authors: authors.join(', ') }),
      },
    });
  }
}
