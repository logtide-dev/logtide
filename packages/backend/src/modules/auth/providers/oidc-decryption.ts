/**
 * Encrypted ID tokens (JWE) for OIDC providers.
 *
 * Some identity providers wrap the signed ID token in a JWE when an encryption
 * key is set on their side. The admin pastes the matching PEM private key and
 * the token is unwrapped before openid-client validates it.
 *
 * openid-client can decrypt on its own, but it only uses a key whose key ID
 * equals the one in the token header, and that ID is chosen by the identity
 * provider (Authentik derives it from its own copy of the key), so it cannot
 * be configured up front. Decrypting here ignores the key ID: the private key
 * either opens the token or it does not.
 */

import crypto from 'crypto';
import { compactDecrypt } from 'jose';

const KEY_MANAGEMENT_ALGORITHMS = [
  'RSA-OAEP',
  'RSA-OAEP-256',
  'RSA-OAEP-384',
  'RSA-OAEP-512',
  'ECDH-ES',
  'ECDH-ES+A128KW',
  'ECDH-ES+A192KW',
  'ECDH-ES+A256KW',
];

const CONTENT_ENCRYPTION_ALGORITHMS = [
  'A128GCM',
  'A192GCM',
  'A256GCM',
  'A128CBC-HS256',
  'A192CBC-HS384',
  'A256CBC-HS512',
];

/** The configured key did not open the encrypted ID token. */
export class IdTokenDecryptionError extends Error {
  constructor() {
    super(
      'the ID token could not be decrypted with the configured decryption key. Check that it is the private key of the encryption certificate set on the identity provider'
    );
    this.name = 'IdTokenDecryptionError';
  }
}

/**
 * Parse a PEM private key and check it is of a kind JWE decryption supports.
 * Throws an Error with a message fit for the admin UI.
 */
export function parseDecryptionKey(pem: string): crypto.KeyObject {
  let key: crypto.KeyObject;
  try {
    key = crypto.createPrivateKey(pem);
  } catch {
    throw new Error('Decryption key is not a valid PEM private key (encrypted keys are not supported)');
  }

  const type = key.asymmetricKeyType;
  if (type === 'rsa' || type === 'x25519') return key;
  if (type === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') return key;

  throw new Error('Decryption key must be an RSA, EC P-256 or X25519 private key');
}

/** A compact JWE has five dot-separated parts, a signed token (JWS) three. */
export function isEncryptedToken(token: unknown): token is string {
  return typeof token === 'string' && token.split('.').length === 5;
}

/**
 * Decrypt a compact JWE and return what it wraps (the signed ID token).
 * Throws when the key does not open it.
 */
export async function decryptToken(jwe: string, key: crypto.KeyObject): Promise<string> {
  const { plaintext } = await compactDecrypt(jwe, key, {
    keyManagementAlgorithms: KEY_MANAGEMENT_ALGORITHMS,
    contentEncryptionAlgorithms: CONTENT_ENCRYPTION_ALGORITHMS,
  });
  return new TextDecoder().decode(plaintext);
}

/**
 * Token endpoint response with an encrypted ID token replaced by the signed
 * token inside it. Any other response is returned untouched.
 */
export async function withDecryptedIdToken(response: Response, key: crypto.KeyObject): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await response.clone().json()) as Record<string, unknown>;
  } catch {
    return response;
  }
  if (!body || !isEncryptedToken(body.id_token)) return response;

  let idToken: string;
  try {
    idToken = await decryptToken(body.id_token, key);
  } catch {
    throw new IdTokenDecryptionError();
  }

  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(JSON.stringify({ ...body, id_token: idToken }), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
