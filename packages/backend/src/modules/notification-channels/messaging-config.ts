/**
 * Saving the config of a channel with encrypted secrets: what the client sends
 * is cleaned, stored secrets it did not retype are kept, and every secret is
 * sealed before it reaches the database.
 */
import { isSealed } from '../../utils/secret-box.js';
import { SECRET_FIELDS } from './channel-secrets.js';
import { SECRET_MASK } from './serialize.js';
import type { MessagingKind } from '../webhooks/types.js';

type Config = Record<string, unknown>;

const FIELDS: Record<MessagingKind, readonly string[]> = {
  telegram: ['botToken', 'chatId', 'topicId'],
  pushover: ['userKey', 'appToken'],
  ntfy: ['serverUrl', 'topic', 'token'],
  jsm: ['apiKey'],
};

function invalid(reason: string): Error {
  return new Error(`Invalid configuration: ${reason}`);
}

function originOf(value: unknown): string | null {
  try {
    return new URL(String(value)).origin;
  } catch {
    return null;
  }
}

/**
 * The known fields of an incoming config, trimmed, without empty or masked
 * values. A sealed value is refused: only the server produces them.
 */
export function cleanConfig(type: MessagingKind, incoming: unknown): Config {
  const source = (incoming ?? {}) as Config;
  const out: Config = {};
  for (const field of FIELDS[type]) {
    const value = source[field];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed === '' || trimmed === SECRET_MASK) continue;
    if (isSealed(trimmed)) throw invalid('type the secret itself, not its stored form');
    out[field] = trimmed;
  }
  return out;
}

/** An incoming update completed with the stored secrets the caller left out. */
export function mergeMessagingConfig(type: MessagingKind, stored: unknown, incoming: unknown): Config {
  const previous = (stored ?? {}) as Config;
  const out = cleanConfig(type, incoming);
  for (const field of SECRET_FIELDS[type]) {
    if (out[field] !== undefined || typeof previous[field] !== 'string') continue;
    // The ntfy token is optional: null removes it.
    if (type === 'ntfy' && (incoming as Config)[field] === null) continue;
    // A stored token only follows the server it was saved for.
    if (type === 'ntfy' && originOf(previous.serverUrl) !== originOf(out.serverUrl)) {
      throw invalid('type the access token again when the server changes, or remove it');
    }
    out[field] = previous[field];
  }
  return out;
}
