import { describe, it, expect } from 'vitest';
import { buildProviderConfig, isMaskedSecret } from './auth-provider-form';

const oidc = {
  issuerUrl: 'https://auth.example.com',
  clientId: 'client',
  clientSecret: '',
  redirectUri: '',
  allowAutoRegister: false,
  trustEmail: false,
  decryptionKey: '',
  removeDecryptionKey: false,
};

const ldap = {
  url: 'ldap://dc.example.com',
  bindDn: 'cn=svc',
  bindPassword: '',
  searchBase: 'dc=example',
  searchFilter: '(uid={{username}})',
  allowAutoRegister: true,
};

describe('isMaskedSecret', () => {
  it('detects the bullet placeholder', () => {
    expect(isMaskedSecret('•'.repeat(8))).toBe(true);
    expect(isMaskedSecret('secret')).toBe(false);
    expect(isMaskedSecret(undefined)).toBe(false);
  });
});

describe('buildProviderConfig', () => {
  it('omits an empty OIDC secret on edit so the stored one is kept', () => {
    const config = buildProviderConfig('oidc', { oidc, ldap }, 'edit');
    expect(config).not.toHaveProperty('clientSecret');
    expect(config.allowAutoRegister).toBe(false);
    expect(config.redirectUri).toBeNull();
  });

  it('omits a masked secret even if one slips into the field', () => {
    const config = buildProviderConfig(
      'oidc',
      { oidc: { ...oidc, clientSecret: '•'.repeat(8) }, ldap },
      'edit'
    );
    expect(config).not.toHaveProperty('clientSecret');
  });

  it('sends a new OIDC secret when one is typed', () => {
    const config = buildProviderConfig('oidc', { oidc: { ...oidc, clientSecret: 'new' }, ldap }, 'edit');
    expect(config.clientSecret).toBe('new');
  });

  it('always sends the secret on create', () => {
    const config = buildProviderConfig('oidc', { oidc: { ...oidc, clientSecret: 's' }, ldap }, 'create');
    expect(config.clientSecret).toBe('s');
    expect(config.redirectUri).toBeUndefined();
  });

  it('sends trustEmail for OIDC and never for LDAP', () => {
    const on = buildProviderConfig('oidc', { oidc: { ...oidc, trustEmail: true }, ldap }, 'edit');
    expect(on.trustEmail).toBe(true);
    const off = buildProviderConfig('oidc', { oidc, ldap }, 'edit');
    expect(off.trustEmail).toBe(false);
    expect(buildProviderConfig('ldap', { oidc, ldap }, 'edit')).not.toHaveProperty('trustEmail');
  });

  it('sends a pasted decryption key, trimmed, and nothing when the field is blank', () => {
    const blankCreate = buildProviderConfig('oidc', { oidc: { ...oidc, clientSecret: 's' }, ldap }, 'create');
    expect(blankCreate).not.toHaveProperty('decryptionKey');
    expect(blankCreate).not.toHaveProperty('removeDecryptionKey');

    const pasted = buildProviderConfig('oidc', { oidc: { ...oidc, decryptionKey: '\n-----BEGIN PRIVATE KEY-----\nabc\n' }, ldap }, 'edit');
    expect(pasted.decryptionKey).toBe('-----BEGIN PRIVATE KEY-----\nabc');

    const masked = buildProviderConfig('oidc', { oidc: { ...oidc, decryptionKey: '•'.repeat(8) }, ldap }, 'edit');
    expect(masked).not.toHaveProperty('decryptionKey');
  });

  it('asks to remove the stored decryption key only on edit and only without a new key', () => {
    const remove = buildProviderConfig('oidc', { oidc: { ...oidc, removeDecryptionKey: true }, ldap }, 'edit');
    expect(remove.removeDecryptionKey).toBe(true);

    const replaced = buildProviderConfig(
      'oidc',
      { oidc: { ...oidc, removeDecryptionKey: true, decryptionKey: 'new-key' }, ldap },
      'edit'
    );
    expect(replaced.decryptionKey).toBe('new-key');
    expect(replaced).not.toHaveProperty('removeDecryptionKey');

    const create = buildProviderConfig('oidc', { oidc: { ...oidc, removeDecryptionKey: true }, ldap }, 'create');
    expect(create).not.toHaveProperty('removeDecryptionKey');
  });

  it('omits an empty LDAP bind password on edit and keeps the auto-register value', () => {
    const config = buildProviderConfig('ldap', { oidc, ldap }, 'edit');
    expect(config).not.toHaveProperty('bindPassword');
    expect(config).toMatchObject({ url: ldap.url, bindDn: 'cn=svc', allowAutoRegister: true });
  });
});
