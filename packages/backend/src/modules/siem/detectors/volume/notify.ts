/**
 * Notices of the volume detectors, to the channels of the detector, else the
 * organization's alert channels, else the owners and admins by email. Never an
 * incident.
 */
import type { Severity } from '@logtide/shared';
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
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
  destinationTag,
} from '../../../notification-channels/resolver.js';
import { notifyMessaging, notifyOnCall } from '../../../notification-channels/dispatch.js';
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

const CLAIM_PREFIX = 'volume_notice:';
const PENDING_PREFIX = 'volume_outbox:';
/**
 * How long a hand-over may take before it is taken for lost with its process.
 * Longer than the window in which the webhook queue folds equal events.
 */
export const LEASE_MS = Math.max(120_000, config.WEBHOOK_DEDUP_WINDOW_MS + 30_000);
/** A notice nobody could be handed for this long is given up. */
const GIVE_UP_MS = 86_400_000;

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');
const identityOf = (n: VolumeNotice) => hashOf(`${n.organizationId}:${n.key}:${n.action}`);

/** Kept until every destination has it, so that nothing depends on one job of the queue. */
async function keep(notice: VolumeNotice): Promise<void> {
  await db
    .insertInto('system_settings')
    .values({
      key: PENDING_PREFIX + identityOf(notice),
      value: JSON.stringify({ since: new Date().toISOString(), notice }),
      description: null,
      updated_by: null,
    })
    .onConflict((oc) => oc.column('key').doNothing())
    .execute();
}

const enqueue = async (notice: VolumeNotice): Promise<void> => {
  await createQueue<VolumeNotice>(VOLUME_NOTICE_QUEUE).add('deliver', notice);
};

/** The pass only keeps and queues: a slow mail server must not hold it. */
export const queueVolumeNotice: Notify = async (notice) => {
  await keep(notice);
  try {
    await enqueue(notice);
  } catch (error) {
    console.error('[VolumeDetector] notice not queued, sent again later:', error instanceof Error ? error.message : error);
  }
};

/** Queues again what was not handed over: a refusal, or a process that died on the way. */
export async function resendPendingNotices(now = new Date(), requeue: Notify = enqueue): Promise<void> {
  const rows = await db
    .selectFrom('system_settings')
    .select(['key', 'value'])
    .where('key', 'like', `${PENDING_PREFIX}%`)
    .where('updated_at', '<', new Date(now.getTime() - LEASE_MS))
    .execute();
  for (const row of rows) {
    const { since, notice } = row.value as { since: string; notice: VolumeNotice };
    if (now.getTime() - new Date(since).getTime() > GIVE_UP_MS) {
      console.error(`[VolumeDetector] notice ${notice.key} could not be handed over for a day, given up`);
      await db.deleteFrom('system_settings').where('key', '=', row.key).execute();
      continue;
    }
    await requeue(notice);
    await db.updateTable('system_settings').set({ updated_at: now }).where('key', '=', row.key).execute();
  }
}

/**
 * Hands one destination its notice. Claimed first, marked as done only once it
 * was accepted. A refusal releases the claim; a claim left by a process that
 * died can be taken after LEASE_MS. True when the destination has the notice.
 */
async function handOver(identity: string, destination: string, send: () => Promise<unknown>): Promise<boolean> {
  const key = CLAIM_PREFIX + hashOf(`${identity}:${destination}`);
  const now = new Date();
  const sending = JSON.stringify('sending');
  const claimed = await db
    .insertInto('system_settings')
    .values({ key, value: sending, description: null, updated_by: null, updated_at: now })
    .onConflict((oc) =>
      oc
        .column('key')
        .doUpdateSet({ updated_at: now })
        .where(sql<boolean>`system_settings.value = ${sending}::jsonb`)
        .where('system_settings.updated_at', '<', new Date(now.getTime() - LEASE_MS)),
    )
    .returning('key')
    .executeTakeFirst();
  if (!claimed) {
    const held = await db.selectFrom('system_settings').select('value').where('key', '=', key).executeTakeFirst();
    return held?.value === 'done';
  }
  try {
    await send();
  } catch (error) {
    console.error('[VolumeDetector] hand-over refused:', error instanceof Error ? error.message : error);
    await db.deleteFrom('system_settings').where('key', '=', key).execute();
    return false;
  }
  await db.updateTable('system_settings').set({ value: JSON.stringify('done') }).where('key', '=', key).execute();
  return true;
}

const LINK = '/dashboard/security/detectors';

export async function forgetNoticeClaims(before: Date): Promise<void> {
  await db
    .deleteFrom('system_settings')
    .where('key', 'like', `${CLAIM_PREFIX}%`)
    .where('updated_at', '<', before)
    .execute();
}

/** Run by the worker of the queue. Throws while a destination has not accepted it. */
export const deliverVolumeNotice: Notify = async (notice) => {
  await keep(notice);
  const identity = identityOf(notice);
  const handOvers: Promise<boolean>[] = [];
  const hand = (destination: string, send: () => Promise<unknown>) =>
    handOvers.push(
      handOver(identity, destination, send).catch((error) => {
        console.error('[VolumeDetector] hand-over failed:', error instanceof Error ? error.message : error);
        return false;
      }),
    );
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
    for (const m of members) {
      hand(`app:${m.user_id}`, () =>
        notificationsService.createNotification({
          userId: m.user_id,
          type: 'monitoring',
          title,
          message,
          organizationId,
          projectId: notice.projectId ?? undefined,
          metadata: { detectorId: notice.detectorId, link: LINK },
        }),
      );
    }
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
    for (const to of emails) hand(`email:${to}`, () => mailer.sendMail({ ...destinationTag(routing.channels, [to]), from: config.SMTP_FROM, to, ...mail }));
  }

  for (const target of targets.webhooks) {
    hand(`webhook:${target.url}`, () =>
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
    );
  }

  for (const target of targets.messaging) {
    hand(`messaging:${target.channelId}`, () =>
      notifyMessaging(target, {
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
      }),
    );
  }

  for (const target of targets.onCall) {
    hand(`oncall:${target.channelId}`, () =>
      notifyOnCall(target, {
        organizationId,
        about,
        action,
        dedupKey: `volume:${notice.key}`,
        eventType: 'channel.notification',
        summary: title,
        link,
      }),
    );
  }

  const accepted = await Promise.all(handOvers);
  if (accepted.includes(false)) throw new Error(`Volume notice ${notice.key} not handed over to every destination`);
  await db.deleteFrom('system_settings').where('key', '=', PENDING_PREFIX + identity).execute();
};
