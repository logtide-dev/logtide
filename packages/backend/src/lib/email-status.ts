/**
 * Whether the instance's email works: the outcome of the latest sends, shared by
 * every process through system_settings. Shown to instance admins only.
 */
import { sql } from 'kysely';
import { config } from '../config/index.js';

const KEY = 'email.delivery_status';
const MAX_ERROR = 500;
/** A burst of equal outcomes writes once. */
const THROTTLE_MS = 10_000;

export interface EmailStatus {
  configured: boolean;
  host: string | null;
  port: number | null;
  secure: boolean;
  from: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
}

let last = { outcome: '', at: 0 };

export function resetEmailStatusThrottle(): void {
  last = { outcome: '', at: 0 };
}

/** An SMTP error without the credentials or anybody's address. */
export function scrubEmailError(error: unknown): string {
  const { SMTP_USER: user, SMTP_PASS: pass } = config;
  const encoded = (value: string) => Buffer.from(value).toString('base64');
  const secrets = [
    ...(pass ? [pass, encoded(pass), encoded(`\0${user ?? ''}\0${pass}`)] : []),
    ...(user ? [user, encoded(user)] : []),
  ].sort((a, b) => b.length - a.length);

  const message = error instanceof Error ? error.message : String(error);
  return secrets
    .reduce((out, secret) => out.split(secret).join('***'), message)
    .replace(/[^\s<>()"':;,]+@[^\s<>()"':;,]+/g, '<address>')
    .replace(/<<address>>/g, '<address>')
    .slice(0, MAX_ERROR);
}

/** Never throws: keeping the status must not break a send. */
export async function recordEmailOutcome(error?: unknown): Promise<void> {
  const at = new Date().toISOString();
  const value = error === undefined ? { lastSuccessAt: at } : { lastFailureAt: at, lastError: scrubEmailError(error) };
  const outcome = error === undefined ? 'ok' : (value.lastError ?? '');
  if (outcome === last.outcome && Date.now() - last.at < THROTTLE_MS) return;
  last = { outcome, at: Date.now() };

  try {
    const { db } = await import('../database/connection.js');
    const json = sql`${JSON.stringify(value)}::jsonb`;
    await db
      .insertInto('system_settings')
      .values({ key: KEY, value: json })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value: sql`system_settings.value || ${json}` }))
      .execute();
  } catch (e) {
    console.warn('[Email] could not record the send status:', e instanceof Error ? e.message : e);
  }
}

/** Wrap a transporter so that every send updates the status. */
export function instrumentTransport<T>(transporter: T): T {
  if (!transporter) return transporter;
  return new Proxy(transporter as object, {
    get(target, property) {
      const member = Reflect.get(target, property);
      if (typeof member !== 'function') return member;
      if (property !== 'sendMail') return member.bind(target);
      return async (...args: unknown[]) => {
        try {
          const info = await member.apply(target, args);
          void recordEmailOutcome();
          return info;
        } catch (error) {
          void recordEmailOutcome(error);
          throw error;
        }
      };
    },
  }) as T;
}

export async function getEmailStatus(): Promise<EmailStatus> {
  const { db } = await import('../database/connection.js');
  const row = await db.selectFrom('system_settings').select('value').where('key', '=', KEY).executeTakeFirst();
  const stored = (row?.value ?? {}) as Partial<EmailStatus>;
  const configured = !!config.SMTP_HOST;

  return {
    configured,
    host: config.SMTP_HOST ?? null,
    port: configured ? config.SMTP_PORT : null,
    secure: configured && config.SMTP_SECURE,
    from: configured ? config.SMTP_FROM : null,
    lastSuccessAt: stored.lastSuccessAt ?? null,
    lastFailureAt: stored.lastFailureAt ?? null,
    lastError: stored.lastError ?? null,
  };
}
