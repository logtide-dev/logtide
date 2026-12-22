/**
 * The email of the notice about detection rules the upgrade changed. One job
 * per admin; a failed send is queued again, later each time.
 */

import nodemailer, { type TransportOptions } from 'nodemailer';
import { db } from '../../database/connection.js';
import { config, isSmtpConfigured } from '../../config/index.js';
import { createQueue } from '../connection.js';
import { instrumentTransport } from '../../lib/email-status.js';

export const SIGMA_NOTICE_QUEUE = 'sigma-notice-email';
/** Waits before the second and following attempts. */
export const SIGMA_NOTICE_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

export interface SigmaNoticeEmailData {
  organizationId: string;
  userId: string;
  subject: string;
  text: string;
  attempt?: number;
}

export async function processSigmaNoticeEmail(job: { data: SigmaNoticeEmailData }): Promise<void> {
  const { organizationId, userId, subject, text, attempt = 0 } = job.data;
  if (!isSmtpConfigured()) return;

  // Looked up now: someone who is no longer an admin, or was disabled, gets nothing.
  const admin = await db
    .selectFrom('organization_members')
    .innerJoin('users', 'users.id', 'organization_members.user_id')
    .select('users.email')
    .where('organization_members.organization_id', '=', organizationId)
    .where('organization_members.user_id', '=', userId)
    .where('organization_members.role', 'in', ['owner', 'admin'])
    .where('users.disabled', '=', false)
    .executeTakeFirst();
  if (!admin) return;

  try {
    const transporter = instrumentTransport(nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_SECURE,
      ...(config.SMTP_USER && config.SMTP_PASS
        ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASS } }
        : {}),
    } as TransportOptions));
    await transporter.sendMail({ from: config.SMTP_FROM, to: admin.email, subject, text });
  } catch (error) {
    const delay = SIGMA_NOTICE_RETRY_MS[attempt];
    if (delay === undefined) {
      console.error('[SigmaNotice] Email not sent after %d attempts, the in-app notice stands:', attempt + 1, error);
      return;
    }
    console.warn('[SigmaNotice] Email not sent, trying again later:', error);
    await createQueue<SigmaNoticeEmailData>(SIGMA_NOTICE_QUEUE).add(
      'send',
      { ...job.data, attempt: attempt + 1 },
      { delay }
    );
  }
}
