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

  it('keeps the stored value when the target stays on the same origin', () => {
    const out = mergeHeaderSecrets({ headers: { Authorization: HEADER_MASK } }, stored, 'https://api.example.com/b');
    expect(out?.headers).toEqual({ Authorization: 'Bearer s3cret' });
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

  it('passes configs without headers through', () => {
    expect(mergeHeaderSecrets(undefined, stored, undefined)).toBeUndefined();
    expect(mergeHeaderSecrets(null, stored, undefined)).toBeNull();
    expect(mergeHeaderSecrets({ method: 'GET' }, stored, undefined)).toEqual({ method: 'GET' });
  });
});
