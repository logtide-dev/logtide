import nodemailer, { type Transporter, type TransportOptions } from 'nodemailer';
import { instrumentTransport } from './email-status.js';
import { config } from '../config/index.js';

let transporter: Transporter | null = null;

/** Connection settings of the configured SMTP server. */
function transportOptions(): Record<string, unknown> {
  const opts: Record<string, unknown> = {
    host: config.SMTP_HOST,
    port: config.SMTP_PORT || 587,
    secure: config.SMTP_SECURE || false,
  };
  if (config.SMTP_USER && config.SMTP_PASS) {
    opts.auth = { user: config.SMTP_USER, pass: config.SMTP_PASS };
  }
  return opts;
}

/**
 * Lazily created SMTP transporter for API-process emails that are sent
 * inline (no queue). Returns null when SMTP is not configured.
 */
export function getMailer(): Transporter | null {
  if (!config.SMTP_HOST) return null;
  if (!transporter) {
    transporter = instrumentTransport(nodemailer.createTransport(transportOptions() as TransportOptions));
  }
  return transporter;
}

/**
 * The admin's "Send test email". Short timeouts, because someone is waiting for
 * the answer. Throws what the SMTP server said.
 */
export async function sendTestEmail(to: string): Promise<void> {
  const test = instrumentTransport(
    nodemailer.createTransport({
      ...transportOptions(),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    } as TransportOptions)
  );
  await test.sendMail({
    from: `"LogTide" <${config.SMTP_FROM || config.SMTP_USER}>`,
    to,
    subject: 'LogTide test email',
    text: 'This is a test email from your LogTide instance. If you can read it, email delivery works.',
  });
}
