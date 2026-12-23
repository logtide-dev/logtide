/**
 * Notifications of a domain expiry phase. Same destinations as the other
 * monitor notifications, different words: nothing here says a service is down.
 */
import nodemailer, { type TransportOptions } from 'nodemailer';
import { instrumentTransport } from '../../lib/email-status.js';
import type { Severity } from '@logtide/shared';
import { config, isSmtpConfigured } from '../../config/index.js';
import { db } from '../../database/connection.js';
import { generateDomainExpiryEmail, getFrontendUrl } from '../../lib/email-templates.js';
import { PHASE_RANK } from '../../modules/monitoring/domain-expiry/phase.js';
import { storedReadNote } from '../../modules/monitoring/domain-expiry/stored-read.js';
import { notificationChannelsService } from '../../modules/notification-channels/index.js';
import { hostOf, notifyMessagingTargets, notifyOnCallTargets } from '../../modules/notification-channels/dispatch.js';
import {
  resolveChannelsForEvent,
  resolveFallbackEmails,
  toDeliveryTargets,
  destinationTag,
} from '../../modules/notification-channels/resolver.js';
import { notificationsService } from '../../modules/notifications/service.js';
import { buildEnvelope, webhookDispatcher } from '../../modules/webhooks/index.js';
import type { MonitorNotificationJob } from './monitor-notification.js';
import { restrictedIncident, restrictedNotice, type IncidentRefs } from '../../modules/incidents/outgoing.js';
import { generateRestrictedIncidentEmail } from '../../lib/email-templates.js';

type DomainJob = MonitorNotificationJob & Required<Pick<MonitorNotificationJob, 'domainExpiry'>>;

function phrase(job: DomainJob): { severity: Severity; title: string; message: string; label: string } {
  const { kind, phase, expiresAt, daysRemaining } = job.domainExpiry;
  const domain = job.target;
  const date = expiresAt?.slice(0, 10);
  if (kind === 'needs_date') {
    return {
      severity: 'medium',
      title: `Expiry date needed: ${job.monitorName}`,
      message: `The registry publishes no expiry date for ${domain}. Edit the monitor and enter it to get notices.`,
      label: 'ACTION NEEDED',
    };
  }
  if (kind === 'renewed') {
    return {
      severity: 'informational',
      title: `Domain renewed: ${job.monitorName}`,
      message: `${domain} was renewed and now expires on ${date}`,
      label: 'RENEWED',
    };
  }
  if (kind === 'expired') {
    return {
      severity: 'critical',
      title: `Domain expired: ${job.monitorName}`,
      message: `${domain} expired on ${date}`,
      label: 'EXPIRED',
    };
  }
  return {
    severity: phase === 'critical' ? 'high' : 'medium',
    title: `Domain expiring: ${job.monitorName}`,
    message: `${domain} expires on ${date}, in ${daysRemaining} ${daysRemaining === 1 ? 'day' : 'days'}`,
    label: 'EXPIRING',
  };
}

function words(job: DomainJob) {
  const said = phrase(job);
  return { ...said, message: said.message + storedReadNote(job.domainExpiry.registry, job.domainExpiry.lastReadAt) };
}

export async function processDomainExpiryNotification(job: DomainJob): Promise<void> {
  const { domainExpiry } = job;
  const org = await db
    .selectFrom('organizations')
    .select(['id', 'name'])
    .where('id', '=', job.organizationId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!org) return;

  const routing = await resolveChannelsForEvent({
    organizationId: job.organizationId,
    eventType: 'monitoring',
    ...(job.channelIds && job.channelIds.length > 0
      ? { explicitChannelIds: job.channelIds }
      : { explicitChannels: await notificationChannelsService.getMonitorChannels(job.monitorId) }),
  });
  const targets = toDeliveryTargets(routing.channels);

  const { severity, title, message, label } = words(job);
  const link = job.incidentId ? `/dashboard/incidents/${job.incidentId}` : `/dashboard/uptime/${job.monitorId}`;
  const url = `${getFrontendUrl()}${link}`;
  // Those told it was critical also hear how it ended.
  const urgent = Math.max(PHASE_RANK[domainExpiry.phase], PHASE_RANK[domainExpiry.previousPhase]) >= PHASE_RANK.critical;

  // The on-call service is paged only while there is an incident to close later.
  const about: IncidentRefs = job.incidentId ? { incidentIds: [job.incidentId] } : { monitorId: job.monitorId };
  if (targets.onCall.length > 0) {
    const trigger = PHASE_RANK[domainExpiry.phase] >= PHASE_RANK.critical;
    if (trigger || PHASE_RANK[domainExpiry.previousPhase] >= PHASE_RANK.critical) {
      await notifyOnCallTargets(targets.onCall, {
        organizationId: job.organizationId,
        about,
        action: trigger ? 'trigger' : 'resolve',
        dedupKey: `monitor:${job.monitorId}`,
        eventType: 'monitor.domain_expiry',
        summary: title,
        severity,
        link: url,
        details: { message, domain: job.target, expires_at: domainExpiry.expiresAt, organization: org.name },
      });
    }
  }
  if (domainExpiry.kind === 'silent') return;

  let members = db
    .selectFrom('organization_members')
    .select('user_id')
    .where('organization_id', '=', job.organizationId);
  if (!urgent) members = members.where('role', 'in', ['owner', 'admin']);
  await Promise.all(
    (await members.execute()).map((member) =>
      notificationsService
        .createNotification({
          userId: member.user_id,
          title,
          message,
          type: 'monitoring',
          organizationId: job.organizationId,
          projectId: job.projectId,
          metadata: { monitorId: job.monitorId, severity, incidentId: job.incidentId ?? null, link },
        })
        .catch((err) => console.error(`[DomainExpiry] Failed to create notification for ${member.user_id}:`, err))
    )
  );

  // A missing date is for whoever manages the monitor, not for the alert destinations.
  const needsDate = domainExpiry.kind === 'needs_date';
  const emails =
    needsDate || routing.fallback ? await resolveFallbackEmails(job.organizationId) : targets.emailRecipients;
  if (isSmtpConfigured() && emails.length > 0) {
    const transporter = instrumentTransport(nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_SECURE,
      ...(config.SMTP_USER && config.SMTP_PASS ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASS } } : {}),
    } as TransportOptions));
    const { html, text } = generateDomainExpiryEmail({
      title,
      message,
      label,
      domain: job.target!,
      expiresAt: domainExpiry.expiresAt,
      organizationName: org.name,
      url,
    });
    const held = await restrictedIncident(job.organizationId, about);
    const notice = held && restrictedNotice(held.incidentId);
    const mail = notice
      ? generateRestrictedIncidentEmail({ organizationName: org.name, message: notice.message, url: notice.link })
      : { subject: `[${label}] ${job.monitorName}`, html, text };
    await Promise.all(
      emails.map((email) =>
        transporter
          .sendMail({ ...destinationTag(routing.channels, [email]), from: config.SMTP_FROM, to: email, ...mail })
          .catch((err) => console.error(`[DomainExpiry] Failed to send email to ${email}:`, err))
      )
    );
  }

  if (needsDate) return;

  // Telegram, Pushover, ntfy
  await notifyMessagingTargets(targets.messaging, {
    organizationId: job.organizationId,
    eventType: 'monitor.domain_expiry',
    eventKey: `${job.monitorId}:expiry:${domainExpiry.noticeId}`,
    about,
    message: {
      title,
      body: message,
      severity,
      link: url,
      action: domainExpiry.kind === 'renewed' ? 'resolve' : 'trigger',
      dedupKey: `monitor:${job.monitorId}`,
    },
  });

  await Promise.all(
    targets.webhooks.map((target) =>
      webhookDispatcher
        .enqueue({
          url: target.url,
          channelId: target.channelId,
          method: target.method,
          headers: target.headers,
          organizationId: job.organizationId,
          eventType: 'monitor.domain_expiry',
          eventId: `${job.monitorId}:expiry:${domainExpiry.noticeId}:${target.url}`,
          about,
          payload: buildEnvelope({
            type: 'monitor.domain_expiry',
            organizationId: job.organizationId,
            projectId: null,
            data: {
              monitor_id: job.monitorId,
              monitor_name: job.monitorName,
              domain: job.target,
              change: domainExpiry.kind,
              phase: domainExpiry.phase,
              expires_at: domainExpiry.expiresAt,
              days_remaining: domainExpiry.daysRemaining,
              last_read_at: domainExpiry.lastReadAt ?? null,
              severity,
              title,
              message,
              organization: { id: org.id, name: org.name },
              incident_id: job.incidentId ?? null,
              link: url,
            },
          }),
        })
        .catch((err) => console.error(`[DomainExpiry] Webhook failed for ${hostOf(target.url)}:`, err))
    )
  );
}
