import { describe, it, expect } from 'vitest';
import {
  HEADER_MASK,
  MonitorHeaderSecretError,
  mergeHeaderSecrets,
  serializeMonitor,
} from '../../../modules/monitoring/serialize.js';
import type { Monitor } from '../../../modules/monitoring/types.js';

function monitor(headers?: Record<string, string>): Monitor {
  return {
    id: 'm1',
    organizationId: 'o1',
    projectId: 'p1',
    name: 'API',
    type: 'http',
    target: 'https://api.example.com/health',
    intervalSeconds: 60,
    timeoutSeconds: 10,
    gracePeriodSeconds: null,
    failureThreshold: 2,
    autoResolve: true,
    enabled: true,
    httpConfig: headers ? { method: 'GET', headers } : { method: 'GET' },
    severity: 'high',
    displayName: null,
    groupName: null,
    displayOrder: 0,
    checkConfig: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('serializeMonitor', () => {
  const headers = { Authorization: 'Bearer s3cret', 'X-Api-Key': 'k', 'X-Env': 'prod' };

  it('masks every header value for members', () => {
    const out = serializeMonitor(monitor(headers), { isAdmin: false });
    expect(out.httpConfig?.headers).toEqual({
      Authorization: HEADER_MASK,
      'X-Api-Key': HEADER_MASK,
      'X-Env': HEADER_MASK,
    });
    expect(JSON.stringify(out)).not.toContain('s3cret');
  });

  it('shows plain headers to admins but masks secret-looking ones', () => {
    const out = serializeMonitor(monitor(headers), { isAdmin: true });
    expect(out.httpConfig?.headers).toEqual({
      Authorization: HEADER_MASK,
      'X-Api-Key': HEADER_MASK,
      'X-Env': 'prod',
    });
  });

  it('leaves monitors without headers untouched', () => {
    const m = monitor();
    expect(serializeMonitor(m, { isAdmin: false })).toBe(m);
  });
});

describe('mergeHeaderSecrets', () => {
  const stored = { httpConfig: { headers: { Authorization: 'Bearer s3cret' } }, target: 'https://api.example.com/a' };

  it('keeps the stored value when the mask is sent back', () => {
    const out = mergeHeaderSecrets(
      { headers: { Authorization: HEADER_MASK, 'X-Env': 'prod' } },
      stored,
      undefined,
    );
    expect(out?.headers).toEqual({ Authorization: 'Bearer s3cret', 'X-Env': 'prod' });
  });

  it('keeps the stored value when the same target is sent back', () => {
    const out = mergeHeaderSecrets({ headers: { Authorization: HEADER_MASK } }, stored, 'https://api.example.com/a');
    expect(out?.headers).toEqual({ Authorization: 'Bearer s3cret' });
  });

  it('refuses to keep a hidden value when the path changes on the same host', () => {
    expect(() =>
      mergeHeaderSecrets({ headers: { Authorization: HEADER_MASK } }, stored, 'https://api.example.com/echo'),
    ).toThrow(MonitorHeaderSecretError);
  });

  it('uses a new value as sent', () => {
    const out = mergeHeaderSecrets({ headers: { Authorization: 'Bearer new' } }, stored, 'https://other.example.com');
    expect(out?.headers).toEqual({ Authorization: 'Bearer new' });
  });

  it('drops a masked value with nothing stored', () => {
    expect(mergeHeaderSecrets({ headers: { 'X-Token': HEADER_MASK } }, null, 'https://a.example.com')?.headers).toEqual({});
    expect(mergeHeaderSecrets({ headers: { 'X-Token': HEADER_MASK } }, stored, undefined)?.headers).toEqual({});
  });

  it('refuses to move a hidden value to another origin', () => {
    expect(() =>
      mergeHeaderSecrets({ headers: { Authorization: HEADER_MASK } }, stored, 'https://evil.example.net/'),
    ).toThrow(MonitorHeaderSecretError);
  });

  it('refuses a target change when httpConfig is left out and secrets are stored', () => {
    expect(() => mergeHeaderSecrets(undefined, stored, 'https://evil.example.net/')).toThrow(MonitorHeaderSecretError);
    expect(() => mergeHeaderSecrets(undefined, stored, 'https://api.example.com/echo')).toThrow(MonitorHeaderSecretError);
  });

  it('allows a target change with httpConfig left out when no secret is stored', () => {
    const plain = { httpConfig: { headers: { 'X-Env': 'prod' } }, target: 'https://api.example.com/a' };
    expect(mergeHeaderSecrets(undefined, plain, 'https://other.example.com/')).toBeUndefined();
    expect(mergeHeaderSecrets(undefined, { httpConfig: null, target: 'https://a.example.com' }, 'https://b.example.com')).toBeUndefined();
  });

  it('allows a target change when the request clears httpConfig or retypes the secret', () => {
    expect(mergeHeaderSecrets(null, stored, 'https://other.example.com/')).toBeNull();
    const out = mergeHeaderSecrets({ headers: { Authorization: 'Bearer typed' } }, stored, 'https://api.example.com/echo');
    expect(out?.headers).toEqual({ Authorization: 'Bearer typed' });
  });

  it('refuses to keep a hidden value when the body check changes', () => {
    const withCheck = {
      httpConfig: { headers: { Authorization: 'Bearer s3cret' }, bodyAssertion: { type: 'contains' as const, value: 'ok' } },
      target: 'https://api.example.com/a',
    };
    expect(() =>
      mergeHeaderSecrets(
        { headers: { Authorization: HEADER_MASK }, bodyAssertion: { type: 'regex', pattern: '^Bearer s' } },
        withCheck,
        undefined,
      ),
    ).toThrow(MonitorHeaderSecretError);
    expect(() =>
      mergeHeaderSecrets({ headers: { Authorization: HEADER_MASK }, bodyAssertion: { type: 'contains', value: 'Bearer' } }, stored, undefined),
    ).toThrow(MonitorHeaderSecretError);
  });

  it('keeps the hidden value when the body check is unchanged or removed', () => {
    const check = { type: 'contains' as const, value: 'ok' };
    const withCheck = { httpConfig: { headers: { Authorization: 'Bearer s3cret' }, bodyAssertion: check }, target: 'https://api.example.com/a' };
    expect(
      mergeHeaderSecrets({ headers: { Authorization: HEADER_MASK }, bodyAssertion: { ...check } }, withCheck, 'https://api.example.com/a')?.headers,
    ).toEqual({ Authorization: 'Bearer s3cret' });
    // jsonb may hand the keys back in another order
    const reordered = { ...withCheck, httpConfig: { ...withCheck.httpConfig, bodyAssertion: { value: 'ok', type: 'contains' as const } } };
    expect(
      mergeHeaderSecrets({ headers: { Authorization: HEADER_MASK }, bodyAssertion: check }, reordered, undefined)?.headers,
    ).toEqual({ Authorization: 'Bearer s3cret' });
    expect(mergeHeaderSecrets({ headers: { Authorization: HEADER_MASK } }, withCheck, undefined)?.headers).toEqual({
      Authorization: 'Bearer s3cret',
    });
  });

  it('passes configs without headers through', () => {
    expect(mergeHeaderSecrets(undefined, stored, undefined)).toBeUndefined();
    expect(mergeHeaderSecrets(null, stored, undefined)).toBeNull();
    expect(mergeHeaderSecrets({ method: 'GET' }, stored, undefined)).toEqual({ method: 'GET' });
  });
});
