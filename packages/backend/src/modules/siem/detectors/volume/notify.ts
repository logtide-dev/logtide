/**
 * Notices of the volume detectors, to the channels of the detector, else the
 * organization's alert channels, else the owners and admins by email. Never an
 * incident.
 */
import type { Severity } from '@logtide/shared';
import { createHash } from 'node:crypto';
import { db } from '../../../../database/connection.js';
import { config, isSmtpConfigured } from '../../../../config/index.js';
import { getMailer } from '../../../../lib/mailer.js';
import { escapeHtml, getFrontendUrl } from '../../../../lib/email/util.js';
import { generateRestrictedIncidentEmail } from '../../../../lib/email-templates.js';
import { restrictedIncident, restrictedNotice, type IncidentRefs } from '../../../incidents/outgoing.js';
import { notificationsService } from '../../../notifications/service.js';
import {
  resolveChannelsForEvent,
  resolveFallbackEmails,
  toDeliveryTargets,
} from '../../../notification-channels/resolver.js';
import { notifyMessagingTargets, notifyOnCallTargets } from '../../../notification-channels/dispatch.js';
import { buildEnvelope, webhookDispatcher } from '../../../webhooks/index.js';
import { createQueue } from '../../../../queue/connection.js';

export interface VolumeNotice {
  organizationId: string;
  detectorId: string;
  projectId: string | null;
  severity: Severity;
  channelIds: string[];
  action: 'trigger' | 'resolve';
  /** The same for a notice and the one that takes it back. */
  key: string;
  title: string;
  message: string;
  /** Its detection, when it has one. It opens no incident, but an analyst can put it in one. */
  detectionId?: string;
}

export type Notify = (notice: VolumeNotice) => Promise<void>;

export const VOLUME_NOTICE_QUEUE = 'volume-notices';

/**
 * The pass only queues: a slow mail server must not hold it, and a notice that
 * fails is tried again.
 */
export const queueVolumeNotice: Notify = async (notice) => {
  await createQueue<VolumeNotice>(VOLUME_NOTICE_QUEUE).add('deliver', notice);
};

const LINK = '/dashboard/security/detectors';

const settle = async (what: string, tasks: Promise<unknown>[]) => {
  for (const result of await Promise.allSettled(tasks)) {
    if (result.status === 'rejected') {
      console.error(`[VolumeDetector] ${what} failed:`, result.reason instanceof Error ? result.reason.message : result.reason);
    }
  }
};

const CLAIM_PREFIX = 'volume_notice:';

/**
 * A notice has an identity (the episode, and whether it opens or closes it).
 * The first delivery takes it; one queued again after a crash does nothing.
 */
async function claim(notice: VolumeNotice): Promise<boolean> {
  const identity = createHash('sha256').update(`${notice.organizationId}:${notice.key}:${notice.action}`).digest('hex');
  const taken = await db
    .insertInto('system_settings')
    .values({ key: CLAIM_PREFIX + identity, value: JSON.stringify(true), description: null, updated_by: null })
    .onConflict((oc) => oc.column('key').doNothing())
    .returning('key')
    .executeTakeFirst();
  return !!taken;
}

export async function forgetNoticeClaims(before: Date): Promise<void> {
  await db
    .deleteFrom('system_settings')
    .where('key', 'like', `${CLAIM_PREFIX}%`)
    .where('updated_at', '<', before)
    .execute();
}

/** Run by the worker of the queue. */
export const deliverVolumeNotice: Notify = async (notice) => {
  if (!(await claim(notice))) return;
  const { organizationId, action, title, message } = notice;
  const eventKey = `volume:${notice.key}:${action}`;
  const routing = await resolveChannelsForEvent({
    organizationId,
    eventType: 'alert',
    explicitChannelIds: notice.channelIds,
    projectId: notice.projectId,
  });
  const targets = toDeliveryTargets(routing.channels);
  const link = `${getFrontendUrl()}${LINK}`;
  const about: IncidentRefs = { detectionIds: notice.detectionId ? [notice.detectionId] : [] };

  if (action === 'trigger') {
    const members = await db
      .selectFrom('organization_members')
      .select('user_id')
      .where('organization_id', '=', organizationId)
      .where('role', 'in', ['owner', 'admin'])
      .execute();
    await settle(
      'in-app notice',
      members.map((m) =>
        notificationsService.createNotification({
          userId: m.user_id,
          type: 'monitoring',
          title,
          message,
          organizationId,
          projectId: notice.projectId ?? undefined,
          metadata: { detectorId: notice.detectorId, link: LINK },
        }),
      ),
    );
  }

  const emails = routing.fallback ? await resolveFallbackEmails(organizationId) : targets.emailRecipients;
  const mailer = getMailer();
  if (mailer && isSmtpConfigured() && emails.length > 0) {
    const held = await restrictedIncident(organizationId, about);
    let mail: { subject: string; html: string; text: string };
    if (held) {
      const cut = restrictedNotice(held.incidentId);
      const organization = await db.selectFrom('organizations').select('name').where('id', '=', organizationId).executeTakeFirst();
      mail = generateRestrictedIncidentEmail({ organizationName: organization?.name ?? '', message: cut.message, url: cut.link });
    } else {
      const url = escapeHtml(link);
      mail = {
        subject: title,
        html: `<p>${escapeHtml(message)}</p><p><a href="${url}">${url}</a></p>`,
        text: `${message}\n\n${link}`,
      };
    }
    await settle(
      'email',
      emails.map((to) =>
        mailer.sendMail({ from: config.SMTP_FROM, to, ...mail }),
      ),
    );
  }

  await settle(
    'webhook',
    targets.webhooks.map((target) =>
      webhookDispatcher.enqueue({
        url: target.url,
        channelId: target.channelId,
        method: target.method,
        headers: target.headers,
        organizationId,
        eventType: 'channel.notification',
        eventId: `${eventKey}:${target.url}`,
        about,
        payload: buildEnvelope({
          type: 'channel.notification',
          organizationId,
          projectId: notice.projectId,
          data: {
            title,
            message,
            severity: notice.severity,
            link,
            metadata: { detectorId: notice.detectorId, category: 'reliability', status: action === 'trigger' ? 'open' : 'resolved' },
          },
        }),
      }),
    ),
  );

  await notifyMessagingTargets(targets.messaging, {
    organizationId,
    eventType: 'channel.notification',
    eventKey,
    about,
    message: {
      title,
      body: message,
      severity: notice.severity,
      link,
      action,
      dedupKey: `volume:${notice.key}`,
    },
  });

  if (targets.onCall.length > 0) {
    await notifyOnCallTargets(targets.onCall, {
      organizationId,
      about,
      action,
      dedupKey: `volume:${notice.key}`,
      eventType: 'channel.notification',
      summary: title,
      link,
    });
  }
};
