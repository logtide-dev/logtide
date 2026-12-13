import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import { CompactEncrypt } from 'jose';
import {
  decryptToken,
  isEncryptedToken,
  parseDecryptionKey,
  withDecryptedIdToken,
} from '../../../modules/auth/providers/oidc-decryption.js';

function pair(type: 'rsa' | 'ec' | 'x25519' | 'ed25519', options: Record<string, unknown> = {}) {
  return crypto.generateKeyPairSync(type as never, options as never) as unknown as crypto.KeyPairKeyObjectResult;
}
const pem = (key: crypto.KeyObject, format: 'pkcs8' | 'pkcs1' = 'pkcs8') => key.export({ type: format, format: 'pem' }) as string;

const INNER = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln';

async function jwe(publicKey: crypto.KeyObject, alg: string, enc: string, kid?: string) {
  return new CompactEncrypt(new TextEncoder().encode(INNER))
    .setProtectedHeader({ alg, enc, cty: 'JWT', ...(kid ? { kid } : {}) })
    .encrypt(publicKey);
}

const tokenResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', 'x-kept': 'yes' } });

describe('oidc decryption keys', () => {
  it('accepts RSA keys in PKCS#8 and PKCS#1 form, EC P-256 and X25519', () => {
    const rsa = pair('rsa', { modulusLength: 2048 }).privateKey;
    expect(parseDecryptionKey(pem(rsa)).asymmetricKeyType).toBe('rsa');
    expect(pem(rsa, 'pkcs1')).toContain('BEGIN RSA PRIVATE KEY');
    expect(parseDecryptionKey(pem(rsa, 'pkcs1')).asymmetricKeyType).toBe('rsa');
    expect(parseDecryptionKey(pem(pair('ec', { namedCurve: 'P-256' }).privateKey)).asymmetricKeyType).toBe('ec');
    expect(parseDecryptionKey(pem(pair('x25519').privateKey)).asymmetricKeyType).toBe('x25519');
  });

  it('rejects text that is not a private key', () => {
    expect(() => parseDecryptionKey('not a key')).toThrow('not a valid PEM private key');
    const { publicKey } = pair('rsa', { modulusLength: 2048 });
    expect(() => parseDecryptionKey(publicKey.export({ type: 'spki', format: 'pem' }) as string)).toThrow(
      'not a valid PEM private key'
    );
  });

  it('rejects a passphrase-protected key', () => {
    const { privateKey } = pair('rsa', { modulusLength: 2048 });
    const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'x' }) as string;
    expect(() => parseDecryptionKey(encrypted)).toThrow('encrypted keys are not supported');
  });

  it('rejects key types JWE cannot use', () => {
    expect(() => parseDecryptionKey(pem(pair('ed25519').privateKey))).toThrow('must be an RSA, EC P-256 or X25519');
    expect(() => parseDecryptionKey(pem(pair('ec', { namedCurve: 'P-384' }).privateKey))).toThrow(
      'must be an RSA, EC P-256 or X25519'
    );
  });
});

describe('decryptToken', () => {
  it('opens RSA tokens whatever the OAEP hash and content encryption', async () => {
    const { publicKey, privateKey } = pair('rsa', { modulusLength: 2048 });
    for (const alg of ['RSA-OAEP', 'RSA-OAEP-256', 'RSA-OAEP-384', 'RSA-OAEP-512']) {
      for (const enc of ['A256GCM', 'A128CBC-HS256', 'A256CBC-HS512']) {
        expect(await decryptToken(await jwe(publicKey, alg, enc), privateKey)).toBe(INNER);
      }
    }
  });

  it('opens EC P-256 and X25519 tokens', async () => {
    const ec = pair('ec', { namedCurve: 'P-256' });
    expect(await decryptToken(await jwe(ec.publicKey, 'ECDH-ES', 'A256GCM'), ec.privateKey)).toBe(INNER);
    expect(await decryptToken(await jwe(ec.publicKey, 'ECDH-ES+A256KW', 'A256CBC-HS512'), ec.privateKey)).toBe(INNER);

    const x = pair('x25519');
    expect(await decryptToken(await jwe(x.publicKey, 'ECDH-ES', 'A256GCM'), x.privateKey)).toBe(INNER);
  });

  it('ignores the key ID in the header', async () => {
    const { publicKey, privateKey } = pair('rsa', { modulusLength: 2048 });
    expect(await decryptToken(await jwe(publicKey, 'RSA-OAEP-256', 'A256GCM', 'chosen-by-the-provider'), privateKey)).toBe(INNER);
  });

  it('fails with another key', async () => {
    const { publicKey } = pair('rsa', { modulusLength: 2048 });
    const other = pair('rsa', { modulusLength: 2048 }).privateKey;
    await expect(decryptToken(await jwe(publicKey, 'RSA-OAEP-256', 'A256GCM'), other)).rejects.toThrow();
  });
});

describe('withDecryptedIdToken', () => {
  it('replaces an encrypted ID token and keeps the rest of the response', async () => {
    const { publicKey, privateKey } = pair('rsa', { modulusLength: 2048 });
    const response = tokenResponse({ access_token: 'at', token_type: 'Bearer', id_token: await jwe(publicKey, 'RSA-OAEP-256', 'A256GCM') });

    const result = await withDecryptedIdToken(response, privateKey);

    expect(result.status).toBe(200);
    expect(result.headers.get('x-kept')).toBe('yes');
    expect(await result.json()).toEqual({ access_token: 'at', token_type: 'Bearer', id_token: INNER });
  });

  it('returns other responses untouched', async () => {
    const { privateKey } = pair('rsa', { modulusLength: 2048 });

    const signed = tokenResponse({ access_token: 'at', id_token: INNER });
    expect(await withDecryptedIdToken(signed, privateKey)).toBe(signed);

    const jwks = tokenResponse({ keys: [] });
    expect(await withDecryptedIdToken(jwks, privateKey)).toBe(jwks);

    const html = new Response('<html>', { status: 502 });
    expect(await withDecryptedIdToken(html, privateKey)).toBe(html);
    expect(await html.text()).toBe('<html>');
  });

  it('says the key is wrong when it does not open the token', async () => {
    const { publicKey } = pair('rsa', { modulusLength: 2048 });
    const other = pair('rsa', { modulusLength: 2048 }).privateKey;
    const response = tokenResponse({ id_token: await jwe(publicKey, 'RSA-OAEP-256', 'A256GCM') });

    await expect(withDecryptedIdToken(response, other)).rejects.toThrow('could not be decrypted with the configured decryption key');
  });

  it('tells a JWE from a JWS by its parts', () => {
    expect(isEncryptedToken('a.b.c.d.e')).toBe(true);
    expect(isEncryptedToken('a.b.c')).toBe(false);
    expect(isEncryptedToken(undefined)).toBe(false);
  });
});
