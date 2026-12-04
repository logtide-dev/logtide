import { describe, it, expect } from 'vitest';
import {
  ACCESS_TOKEN_SCOPES,
  ACCESS_TOKEN_WRITABLE_SCOPES,
  ACCESS_TOKEN_OWNER_TYPES,
  ACCESS_TOKEN_PREFIX,
  createAccessTokenSchema,
} from './access-token.js';

const PID = '11111111-1111-4111-8111-111111111111';

const valid = {
  name: 'ci token',
  scopes: ['logs', 'traces'],
  allProjects: false,
  projectIds: [PID],
  expiresAt: null,
};

describe('access token constants', () => {
  it('exposes the scopes, owner types and prefix', () => {
    expect([...ACCESS_TOKEN_SCOPES]).toEqual([
      'logs', 'traces', 'alerts', 'metrics', 'security', 'errors', 'monitoring', 'dashboards', 'sessions',
    ]);
    expect([...ACCESS_TOKEN_WRITABLE_SCOPES]).toEqual(['alerts', 'security', 'errors', 'monitoring', 'dashboards']);
    expect([...ACCESS_TOKEN_OWNER_TYPES]).toEqual(['organization', 'user']);
    expect(ACCESS_TOKEN_PREFIX).toBe('lta_');
  });
});

describe('createAccessTokenSchema', () => {
  it('accepts a valid body', () => {
    expect(createAccessTokenSchema.safeParse(valid).success).toBe(true);
  });

  it('accepts allProjects with no project ids and a future expiry', () => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const r = createAccessTokenSchema.safeParse({
      ...valid, allProjects: true, projectIds: [], expiresAt: future,
    });
    expect(r.success).toBe(true);
  });

  it('rejects empty scopes', () => {
    expect(createAccessTokenSchema.safeParse({ ...valid, scopes: [] }).success).toBe(false);
  });

  it('rejects duplicate scopes', () => {
    expect(createAccessTokenSchema.safeParse({ ...valid, scopes: ['logs', 'logs'] }).success).toBe(false);
  });

  it('rejects an unknown scope', () => {
    expect(createAccessTokenSchema.safeParse({ ...valid, scopes: ['nonsense'] }).success).toBe(false);
  });

  it('rejects allProjects false with no project ids', () => {
    expect(createAccessTokenSchema.safeParse({ ...valid, projectIds: [] }).success).toBe(false);
  });

  it('rejects allProjects true with a project id', () => {
    expect(createAccessTokenSchema.safeParse({ ...valid, allProjects: true }).success).toBe(false);
  });

  it('rejects an expiry in the past', () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(createAccessTokenSchema.safeParse({ ...valid, expiresAt: past }).success).toBe(false);
  });

  it('rejects a name of 101 characters and an empty name', () => {
    expect(createAccessTokenSchema.safeParse({ ...valid, name: 'a'.repeat(101) }).success).toBe(false);
    expect(createAccessTokenSchema.safeParse({ ...valid, name: '' }).success).toBe(false);
    expect(createAccessTokenSchema.safeParse({ ...valid, name: 'a'.repeat(100) }).success).toBe(true);
  });

  it('rejects more than 200 project ids and non-guid ids', () => {
    expect(createAccessTokenSchema.safeParse({ ...valid, projectIds: ['nope'] }).success).toBe(false);
    const many = Array.from({ length: 201 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    expect(createAccessTokenSchema.safeParse({ ...valid, projectIds: many }).success).toBe(false);
  });
});

describe('createAccessTokenSchema writeScopes', () => {
  it('defaults omitted writeScopes to an empty array', () => {
    const r = createAccessTokenSchema.safeParse(valid);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.writeScopes).toEqual([]);
  });

  it('accepts writeScopes that are a subset of scopes', () => {
    const r = createAccessTokenSchema.safeParse({
      ...valid, scopes: ['alerts', 'errors'], writeScopes: ['errors'],
    });
    expect(r.success).toBe(true);
  });

  it('rejects a scope that is not writable', () => {
    expect(createAccessTokenSchema.safeParse({ ...valid, writeScopes: ['logs'] }).success).toBe(false);
  });

  it('rejects writeScopes outside scopes', () => {
    const r = createAccessTokenSchema.safeParse({
      ...valid, scopes: ['alerts'], writeScopes: ['errors'],
    });
    expect(r.success).toBe(false);
    if (!r.success) expect(JSON.stringify(r.error.issues)).toContain('writeScopes must be a subset of scopes');
  });

  it('rejects duplicate writeScopes', () => {
    expect(
      createAccessTokenSchema.safeParse({ ...valid, scopes: ['alerts'], writeScopes: ['alerts', 'alerts'] }).success,
    ).toBe(false);
  });
});
