import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import { config, configSchema } from '../../config/index.js';
import { encryptionAvailable, sealSecret, openSecret, isSealed } from '../../utils/secret-box.js';

const KEY = randomBytes(32).toString('base64');
const OTHER_KEY = randomBytes(32).toString('base64');
const AAD = { organizationId: 'org-1', rowId: 'row-1', field: 'token' };
const mutable = config as { LOGTIDE_ENCRYPTION_KEY?: string };

describe('secret-box', () => {
  let original: string | undefined;
  beforeEach(() => {
    original = mutable.LOGTIDE_ENCRYPTION_KEY;
    mutable.LOGTIDE_ENCRYPTION_KEY = KEY;
  });
  afterEach(() => {
    mutable.LOGTIDE_ENCRYPTION_KEY = original;
  });

  it('seals and opens a secret', () => {
    const sealed = sealSecret('tök3n-segreto', AAD);
    expect(sealed).toMatch(/^v1:[0-9a-f]{8}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain('segreto');
    expect(isSealed(sealed)).toBe(true);
    expect(openSecret(sealed, AAD)).toEqual({ ok: true, value: 'tök3n-segreto' });
  });

  it('uses a new nonce every time', () => {
    expect(sealSecret('same', AAD)).not.toBe(sealSecret('same', AAD));
  });

  it('does not open on another row, organization or field', () => {
    const sealed = sealSecret('abc', AAD);
    expect(openSecret(sealed, { ...AAD, rowId: 'row-2' })).toEqual({ ok: false, reason: 'corrupt' });
    expect(openSecret(sealed, { ...AAD, organizationId: 'org-2' })).toEqual({ ok: false, reason: 'corrupt' });
    expect(openSecret(sealed, { ...AAD, field: 'apiKey' })).toEqual({ ok: false, reason: 'corrupt' });
  });

  it('reports a changed or missing key', () => {
    const sealed = sealSecret('abc', AAD);
    mutable.LOGTIDE_ENCRYPTION_KEY = OTHER_KEY;
    expect(openSecret(sealed, AAD)).toEqual({ ok: false, reason: 'wrong_key' });
    mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
    expect(openSecret(sealed, AAD)).toEqual({ ok: false, reason: 'no_key' });
    expect(encryptionAvailable()).toBe(false);
    expect(() => sealSecret('abc', AAD)).toThrow(/LOGTIDE_ENCRYPTION_KEY/);
  });

  it('reports damaged values', () => {
    const [v, id, nonce, data] = sealSecret('abcdef', AAD).split(':');
    const flipped = (data[0] === 'A' ? 'B' : 'A') + data.slice(1);
    for (const bad of [`${v}:${id}:${nonce}:${flipped}`, `${v}:${id}:${nonce}:AAAA`, 'plain', 'v1:x']) {
      expect(openSecret(bad, AAD)).toEqual({ ok: false, reason: 'corrupt' });
    }
  });

  it('does not take ordinary tokens for sealed values', () => {
    for (const plain of ['123456:ABC-def', 'tk_AgQdq7mVBoFD37zQVN29RhuMzNIz2', 'v1:abc', '']) {
      expect(isSealed(plain)).toBe(false);
    }
  });
});

describe('LOGTIDE_ENCRYPTION_KEY', () => {
  const base = {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/d',
    API_KEY_SECRET: 'x'.repeat(32),
  };

  it('accepts 32 bytes in base64 and treats an empty value as unset', () => {
    expect(configSchema.parse({ ...base, LOGTIDE_ENCRYPTION_KEY: KEY }).LOGTIDE_ENCRYPTION_KEY).toBe(KEY);
    expect(configSchema.parse({ ...base, LOGTIDE_ENCRYPTION_KEY: '' }).LOGTIDE_ENCRYPTION_KEY).toBeUndefined();
    expect(configSchema.parse(base).LOGTIDE_ENCRYPTION_KEY).toBeUndefined();
  });

  it.each([
    ['16 bytes', randomBytes(16).toString('base64')],
    ['33 bytes', randomBytes(33).toString('base64')],
    ['not base64', '!'.repeat(44)],
  ])('refuses %s, naming the variable and not the value', (_label, value) => {
    const result = configSchema.safeParse({ ...base, LOGTIDE_ENCRYPTION_KEY: value });
    expect(result.success).toBe(false);
    const issue = result.error!.issues[0];
    expect(issue.path).toEqual(['LOGTIDE_ENCRYPTION_KEY']);
    expect(issue.message).toContain('LOGTIDE_ENCRYPTION_KEY');
    expect(JSON.stringify(result.error!.issues)).not.toContain(value);
  });
});
