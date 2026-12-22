/**
 * Encryption of secrets stored in the database (AES-256-GCM, random nonce).
 *
 * Format: `v1:<key id>:<nonce>:<ciphertext + tag>`, the last two in base64url.
 * The key id tells a changed key apart from damaged data. Organization, row and
 * field are authenticated with the value, so a secret copied onto another row or
 * moved to another field does not open. The key is LOGTIDE_ENCRYPTION_KEY; there is no rotation yet, the
 * format leaves room for it.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { config } from '../config/index.js';

export interface SecretContext {
  organizationId: string;
  rowId: string;
  /** Name of the column or config field that holds the value. */
  field: string;
}

export type OpenResult =
  | { ok: true; value: string }
  | { ok: false; reason: 'no_key' | 'wrong_key' | 'corrupt' };

const SEALED = /^v1:([0-9a-f]{8}):([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22,})$/;
const TAG_BYTES = 16;

function loadKey(): { key: Buffer; id: string } | null {
  const encoded = config.LOGTIDE_ENCRYPTION_KEY;
  if (!encoded) return null;
  const key = Buffer.from(encoded, 'base64');
  const id = createHash('sha256').update('logtide-key-id').update(key).digest('hex').slice(0, 8);
  return { key, id };
}

function aadOf(context: SecretContext): Buffer {
  return Buffer.from(JSON.stringify([context.organizationId, context.rowId, context.field]));
}

export function encryptionAvailable(): boolean {
  return loadKey() !== null;
}

export function isSealed(value: string): boolean {
  return SEALED.test(value);
}

export function sealSecret(plain: string, context: SecretContext): string {
  const loaded = loadKey();
  if (!loaded) throw new Error('LOGTIDE_ENCRYPTION_KEY is not set');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', loaded.key, nonce);
  cipher.setAAD(aadOf(context));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `v1:${loaded.id}:${nonce.toString('base64url')}:${data.toString('base64url')}`;
}

export function openSecret(sealed: string, context: SecretContext): OpenResult {
  const match = SEALED.exec(sealed);
  if (!match) return { ok: false, reason: 'corrupt' };
  const loaded = loadKey();
  if (!loaded) return { ok: false, reason: 'no_key' };
  const [, keyId, nonce, encoded] = match;
  if (keyId !== loaded.id) return { ok: false, reason: 'wrong_key' };
  try {
    const data = Buffer.from(encoded, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', loaded.key, Buffer.from(nonce, 'base64url'), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aadOf(context));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - TAG_BYTES)), decipher.final()]);
    return { ok: true, value: plain.toString('utf8') };
  } catch {
    return { ok: false, reason: 'corrupt' };
  }
}
