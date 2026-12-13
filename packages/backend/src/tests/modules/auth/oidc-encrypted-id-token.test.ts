import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { OidcProvider } from '../../../modules/auth/providers/oidc-provider.js';

// End to end against the real openid-client: a local identity provider signs
// an ID token and wraps it in a JWE, the way providers with an encryption key
// configured do.

const b64u = (input: Buffer | string) => Buffer.from(input).toString('base64url');

const CLIENT_ID = 'logtide-client';
const NONCE = 'nonce-1';

const signing = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const encryption = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

let server: http.Server;
let issuer: string;
// What the token endpoint wraps the ID token with, set per test.
let jweAlg: 'RSA-OAEP' | 'RSA-OAEP-256' = 'RSA-OAEP-256';
// Key ID the provider puts in the JWE header; it is the provider's choice.
let jweKid: string | undefined;

function signedIdToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64u(JSON.stringify({ alg: 'RS256', kid: 'sig-1', typ: 'JWT' }));
  const payload = b64u(
    JSON.stringify({
      iss: issuer,
      aud: CLIENT_ID,
      sub: 'user-42',
      iat: now,
      exp: now + 300,
      nonce: NONCE,
      email: 'Person@Example.com',
      email_verified: true,
      name: 'Encrypted Person',
    })
  );
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), signing.privateKey);
  return `${header}.${payload}.${b64u(signature)}`;
}

function encrypt(jwt: string): string {
  const header = b64u(JSON.stringify({ alg: jweAlg, enc: 'A256GCM', cty: 'JWT', ...(jweKid ? { kid: jweKid } : {}) }));
  const cek = crypto.randomBytes(32);
  const encryptedKey = crypto.publicEncrypt(
    {
      key: encryption.publicKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: jweAlg === 'RSA-OAEP' ? 'sha1' : 'sha256',
    },
    cek
  );
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', cek, iv);
  cipher.setAAD(Buffer.from(header, 'ascii'));
  const ciphertext = Buffer.concat([cipher.update(jwt, 'utf8'), cipher.final()]);
  return [header, b64u(encryptedKey), b64u(iv), b64u(ciphertext), b64u(cipher.getAuthTag())].join('.');
}

function provider(decryptionKey?: string) {
  return new OidcProvider({
    id: 'jwe-test',
    type: 'oidc',
    name: 'Encrypting IdP',
    slug: 'jwe-idp',
    enabled: true,
    isDefault: false,
    displayOrder: 1,
    icon: null,
    config: { issuerUrl: issuer, clientId: CLIENT_ID, clientSecret: 'secret', ...(decryptionKey ? { decryptionKey } : {}) },
    createdAt: new Date(),
    updatedAt: new Date(),
  } as never);
}

const callback = {
  code: 'code-1',
  state: 'state-1',
  redirectUri: 'http://localhost/callback',
  codeVerifier: 'verifier-verifier-verifier-verifier-verifier-1',
};

const pkcs8 = (key: crypto.KeyObject) => key.export({ type: 'pkcs8', format: 'pem' }) as string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const json = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/.well-known/openid-configuration') {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
      });
    }
    if (req.url === '/jwks') {
      return json({ keys: [{ ...signing.publicKey.export({ format: 'jwk' }), kid: 'sig-1', alg: 'RS256', use: 'sig' }] });
    }
    if (req.url === '/token') {
      req.resume();
      return req.on('end', () => json({ access_token: 'at-1', token_type: 'Bearer', id_token: encrypt(signedIdToken()) }));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('OIDC sign-in with an encrypted ID token', () => {
  beforeEach(() => {
    jweAlg = 'RSA-OAEP-256';
    jweKid = undefined;
  });

  it('decrypts when the token header names a key ID only the provider knows', async () => {
    jweKid = '5f4dcc3b5aa765d61d8327deb882cf99';
    const result = await provider(pkcs8(encryption.privateKey)).handleCallback(callback, NONCE);

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.email).toBe('person@example.com');
  });

  it('keeps working when the provider changes the key ID between sign-ins', async () => {
    const p = provider(pkcs8(encryption.privateKey));
    jweKid = 'first-kid';
    expect((await p.handleCallback(callback, NONCE)).success).toBe(true);
    jweKid = 'second-kid';
    expect((await p.handleCallback(callback, NONCE)).success).toBe(true);
    jweKid = undefined;
    expect((await p.handleCallback(callback, NONCE)).success).toBe(true);
  });

  it('decrypts the ID token with the configured key (RSA-OAEP-256)', async () => {
    jweAlg = 'RSA-OAEP-256';
    const result = await provider(pkcs8(encryption.privateKey)).handleCallback(callback, NONCE);

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.providerUserId).toBe('user-42');
    expect(result.email).toBe('person@example.com');
    expect(result.emailVerified).toBe(true);
  });

  it('decrypts when the provider uses RSA-OAEP (SHA-1) with the same key', async () => {
    jweAlg = 'RSA-OAEP';
    const result = await provider(pkcs8(encryption.privateKey)).handleCallback(callback, NONCE);

    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it('accepts the key in PKCS#1 PEM form', async () => {
    jweAlg = 'RSA-OAEP-256';
    const pkcs1 = encryption.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
    const result = await provider(pkcs1).handleCallback(callback, NONCE);

    expect(result.success).toBe(true);
  });

  it('fails with a message that names the cause when no key is configured', async () => {
    const result = await provider().handleCallback(callback, NONCE);

    expect(result.success).toBe(false);
    expect(result.error).toContain('encrypted ID token');
  });

  it('fails with the wrong key', async () => {
    const result = await provider(pkcs8(otherKey.privateKey)).handleCallback(callback, NONCE);

    expect(result.success).toBe(false);
    expect(result.error).toContain('could not be decrypted with the configured decryption key');
  });
});
