/**
 * Which fields of a channel config are secrets, and how they are stored.
 *
 * Only the channel types added in 1.10 are listed: they encrypt their secrets
 * when LOGTIDE_ENCRYPTION_KEY is set and store them as given otherwise. The
 * older types (webhook, PagerDuty) keep storing theirs as they always have.
 */
import { encryptionAvailable, isSealed, openSecret, sealSecret, type SecretContext } from '../../utils/secret-box.js';

export const SECRET_FIELDS: Readonly<Record<string, readonly string[]>> = {
  telegram: ['botToken'],
  pushover: ['userKey', 'appToken'],
  ntfy: ['token'],
  jsm: ['apiKey'],
};

export type SecretState = 'encrypted' | 'plain' | 'reconnect' | 'none';

type Config = Record<string, unknown>;

/** The row a config belongs to; each secret is also bound to its own field name. */
type RowContext = Omit<SecretContext, 'field'>;

function storedSecrets(type: string, config: Config): [string, string][] {
  return (SECRET_FIELDS[type] ?? []).flatMap((field) => {
    const value = config[field];
    return typeof value === 'string' && value !== '' ? [[field, value] as [string, string]] : [];
  });
}

/** Encrypt every secret still in clear. Without a key the config is returned as it is. */
export function sealConfig<T>(type: string, config: T, context: RowContext): T {
  if (!encryptionAvailable()) return config;
  const out = { ...(config as Config) };
  for (const [field, value] of storedSecrets(type, out)) {
    if (!isSealed(value)) out[field] = sealSecret(value, { ...context, field });
  }
  return out as T;
}

/** The config with its secrets in clear, or why one of them cannot be read. */
export function openConfig<T>(
  type: string,
  config: T,
  context: RowContext
): { ok: true; config: T } | { ok: false; reason: 'no_key' | 'wrong_key' | 'corrupt' } {
  const out = { ...(config as Config) };
  for (const [field, value] of storedSecrets(type, out)) {
    if (!isSealed(value)) continue;
    const opened = openSecret(value, { ...context, field });
    if (!opened.ok) return opened;
    out[field] = opened.value;
  }
  return { ok: true, config: out as T };
}

export function secretState(type: string, config: unknown, context: RowContext): SecretState {
  const stored = storedSecrets(type, (config ?? {}) as Config);
  if (stored.length === 0) return 'none';
  if (!openConfig(type, config, context).ok) return 'reconnect';
  return stored.every(([, value]) => isSealed(value)) ? 'encrypted' : 'plain';
}

/** Secret values of a config in clear, to scrub them from anything that is kept. */
export function secretValues(type: string, config: unknown): string[] {
  return storedSecrets(type, (config ?? {}) as Config).map(([, value]) => value);
}
