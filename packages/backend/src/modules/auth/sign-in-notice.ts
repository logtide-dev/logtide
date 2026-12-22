import { db } from '../../database/connection.js';
import { config } from '../../config/index.js';
import { getMailer } from '../../lib/mailer.js';
import { notificationsService } from '../notifications/service.js';

const TITLE = 'Someone is trying to sign in to your account';
const TEXT =
  'There were many failed attempts to sign in to your account in the last 15 minutes. ' +
  'If this was not you, make sure your password is strong and not used anywhere else. ' +
  'Signing in can take a few seconds longer while this goes on.';

/** Tells the owner of an account, in the product and by mail. Nothing for an unknown address. */
export async function sendSignInNotice(email: string): Promise<void> {
  const user = await db
    .selectFrom('users')
    .select(['id', 'email', 'disabled'])
    .where('email', '=', email.toLowerCase().trim())
    .executeTakeFirst();
  if (!user || user.disabled) return;

  await notificationsService.createNotification({
    userId: user.id,
    type: 'system',
    title: TITLE,
    message: TEXT,
    metadata: { kind: 'sign_in_attempts' },
  });
  await getMailer()?.sendMail({
    from: `"LogTide" <${config.SMTP_FROM || config.SMTP_USER}>`,
    to: user.email,
    subject: TITLE,
    text: TEXT,
  });
}
