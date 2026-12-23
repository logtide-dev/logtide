import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { config } from '../../../../config/index.js';
import { credentialsFor, defaultUsername, openCredentials, sealCredentials } from '../../../../modules/sigma/sources/credentials.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const row = (token: string | null, extra = {}) => ({ id: ID, organization_id: ORG, token, url: 'https://github.com/acme/rules.git', ...extra });

describe('repository credentials', () => {
  const settings = config as { LOGTIDE_ENCRYPTION_KEY?: string };
  const configured = settings.LOGTIDE_ENCRYPTION_KEY;
  beforeAll(() => {
    settings.LOGTIDE_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  });
  afterAll(() => {
    settings.LOGTIDE_ENCRYPTION_KEY = configured;
  });

  it('uses the user name each host wants, unless one was set', () => {
    expect(defaultUsername('https://github.com/a/b')).toBe('x-access-token');
    expect(defaultUsername('https://bitbucket.org/a/b')).toBe('x-bitbucket-api-token-auth');
    expect(defaultUsername('https://git.example.com/a/b')).toBe('oauth2');
    expect(credentialsFor(row(sealCredentials(ORG, ID, { username: null, token: 't' })))).toEqual({ username: 'x-access-token', token: 't' });
    expect(credentialsFor(row(sealCredentials(ORG, ID, { username: 'me', token: 't' })))).toEqual({ username: 'me', token: 't' });
    expect(credentialsFor(row(null))).toBeNull();
  });

  it('opens only on its own row, with the same key', () => {
    const sealed = sealCredentials(ORG, ID, { username: null, token: 'SECRETTOKEN' });
    expect(sealed).not.toContain('SECRETTOKEN');
    expect(openCredentials(row(sealed, { id: ORG }))).toBe('unreadable');
    expect(openCredentials(row(sealed, { organization_id: ID }))).toBe('unreadable');
    const key = settings.LOGTIDE_ENCRYPTION_KEY;
    settings.LOGTIDE_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
    expect(openCredentials(row(sealed))).toBe('unreadable');
    settings.LOGTIDE_ENCRYPTION_KEY = key;
  });
});
