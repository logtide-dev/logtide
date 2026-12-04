import { describe, it, expect } from 'vitest';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import {
  resolveMcpCredential,
  pickProject,
  pickOrganization,
  requireScope,
  requireWrite,
  requireFullOrganization,
  assertItemReachable,
  API_KEY_SCOPES,
  McpToolError,
  type McpAccessContext,
} from '../../../modules/mcp/access-context.js';
import {
  createTestContext,
  createTestUser,
  createTestOrganization,
  createTestProject,
  createTestApiKey,
} from '../../helpers/index.js';

const base = { origin: undefined, ip: '203.0.113.7' };

async function orgToken(
  organizationId: string,
  createdBy: string,
  over: Partial<Parameters<typeof accessTokensService.create>[0]> = {},
) {
  return accessTokensService.create({
    ownerType: 'organization',
    organizationId,
    userId: null,
    createdBy,
    name: 't',
    scopes: ['logs'],
    allProjects: false,
    projectIds: [],
    expiresAt: null,
    ...over,
  });
}

async function resolveOk(authorizationHeader: string) {
  const r = await resolveMcpCredential({ apiKeyHeader: undefined, authorizationHeader, ...base });
  if (!r.ok) throw new Error(`expected ok, got ${r.status} ${r.message}`);
  return r.context;
}

describe('resolveMcpCredential', () => {
  it('rejects a request without credentials', async () => {
    const r = await resolveMcpCredential({ apiKeyHeader: undefined, authorizationHeader: undefined, ...base });
    expect(r).toEqual({
      ok: false,
      status: 401,
      message:
        'Missing credentials: send X-API-Key or Authorization: Bearer with a project API key or an access token',
    });
  });

  it('resolves a full API key from X-API-Key', async () => {
    const { project, organization, apiKey } = await createTestContext();
    const r = await resolveMcpCredential({ apiKeyHeader: apiKey.plainKey, authorizationHeader: undefined, ...base });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.context.credential).toBe('api_key');
    expect(r.context.credentialId).toBe(apiKey.id);
    expect(r.context.projects).toEqual([
      { id: project.id, name: project.name, organizationId: organization.id },
    ]);
    expect([...r.context.scopes].sort()).toEqual([...API_KEY_SCOPES].sort());
    expect(r.context.writeScopes.size).toBe(0);
    expect(r.context.owner).toEqual({ type: 'api_key' });
    expect(r.context.fullOrganizations.has(organization.id)).toBe(true);
  });

  it('resolves the same key sent as Authorization Bearer', async () => {
    const { project, apiKey } = await createTestContext();
    const ctx = await resolveOk(`Bearer ${apiKey.plainKey}`);
    expect(ctx.credential).toBe('api_key');
    expect(ctx.projects.map((p) => p.id)).toEqual([project.id]);
  });

  it('prefers X-API-Key over Authorization', async () => {
    const { apiKey } = await createTestContext();
    const r = await resolveMcpCredential({
      apiKeyHeader: apiKey.plainKey,
      authorizationHeader: 'Bearer lta_' + 'a'.repeat(64),
      ...base,
    });
    expect(r.ok).toBe(true);
  });

  it('refuses a write-only key with 403', async () => {
    const project = await createTestProject();
    const key = await createTestApiKey({ projectId: project.id, type: 'write' });
    const r = await resolveMcpCredential({ apiKeyHeader: key.plainKey, authorizationHeader: undefined, ...base });
    expect(r).toEqual({
      ok: false,
      status: 403,
      message: 'This API key is write-only. Create a full-access key, or an access token, to use MCP.',
    });
  });

  it('gives 401 for an unknown key', async () => {
    const r = await resolveMcpCredential({
      apiKeyHeader: 'lp_doesnotexist',
      authorizationHeader: undefined,
      ...base,
    });
    expect(r).toEqual({ ok: false, status: 401, message: 'Invalid credentials' });
  });

  it('gives 401 for a session token (not an API key or access token)', async () => {
    const r = await resolveMcpCredential({
      apiKeyHeader: undefined,
      authorizationHeader: 'Bearer 0d9f1c1e-session-token',
      ...base,
    });
    expect(r).toEqual({ ok: false, status: 401, message: 'Invalid credentials' });
  });

  it('gives 401 for an unknown lta_ token', async () => {
    const r = await resolveMcpCredential({
      apiKeyHeader: undefined,
      authorizationHeader: `Bearer lta_${'0'.repeat(64)}`,
      ...base,
    });
    expect(r).toEqual({ ok: false, status: 401, message: 'Invalid credentials' });
  });

  it('enforces the API key allowlist with the request IP in the message', async () => {
    const project = await createTestProject();
    const key = await createTestApiKey({ projectId: project.id, type: 'full', allowedOrigins: ['10.0.0.0/8'] });

    const denied = await resolveMcpCredential({
      apiKeyHeader: key.plainKey,
      authorizationHeader: undefined,
      origin: undefined,
      ip: '203.0.113.7',
    });
    expect(denied).toEqual({
      ok: false,
      status: 403,
      message: 'Request origin or IP not in API key allowlist (request IP: 203.0.113.7)',
    });

    const allowed = await resolveMcpCredential({
      apiKeyHeader: key.plainKey,
      authorizationHeader: undefined,
      origin: undefined,
      ip: '10.1.2.3',
    });
    expect(allowed.ok).toBe(true);
  });

  it('gives an empty project list to a key whose project was soft-deleted', async () => {
    const { project, apiKey } = await createTestContext();
    // warm the verify cache, then delete the project
    await resolveMcpCredential({ apiKeyHeader: apiKey.plainKey, authorizationHeader: undefined, ...base });
    await db
      .updateTable('projects')
      .set({ deleted_at: new Date() })
      .where('id', '=', project.id)
      .where('organization_id', '=', project.organization_id)
      .execute();
    const r = await resolveMcpCredential({ apiKeyHeader: apiKey.plainKey, authorizationHeader: undefined, ...base });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.context.projects).toEqual([]);
    expect(r.context.fullOrganizations.size).toBe(0);
  });

  it('resolves an organization token to its projects and scopes', async () => {
    const { user, organization, project } = await createTestContext();
    const other = await createTestProject({ organizationId: organization.id, userId: user.id });
    const { token, record } = await orgToken(organization.id, user.id, {
      scopes: ['logs', 'traces'],
      projectIds: [project.id],
    });
    const ctx = await resolveOk(`Bearer ${token}`);
    expect(ctx.credential).toBe('access_token');
    expect(ctx.credentialId).toBe(record.id);
    expect(ctx.projects.map((p) => p.id)).toEqual([project.id]);
    expect(ctx.projects.map((p) => p.id)).not.toContain(other.id);
    expect([...ctx.scopes].sort()).toEqual(['logs', 'traces']);
    expect(ctx.writeScopes.size).toBe(0);
    expect(ctx.owner).toEqual({ type: 'organization', organizationId: organization.id });
    // one of two projects: not the whole organization
    expect(ctx.fullOrganizations.has(organization.id)).toBe(false);
  });

  it('marks the organization as full for an allProjects token', async () => {
    const { user, organization } = await createTestContext();
    await createTestProject({ organizationId: organization.id, userId: user.id });
    const { token } = await orgToken(organization.id, user.id, { allProjects: true });
    const ctx = await resolveOk(`Bearer ${token}`);
    expect(ctx.projects).toHaveLength(2);
    expect(ctx.fullOrganizations.has(organization.id)).toBe(true);
  });

  it('does not count soft-deleted projects against fullOrganizations', async () => {
    const { user, organization, project } = await createTestContext();
    const gone = await createTestProject({ organizationId: organization.id, userId: user.id });
    await db
      .updateTable('projects')
      .set({ deleted_at: new Date() })
      .where('id', '=', gone.id)
      .where('organization_id', '=', organization.id)
      .execute();
    const { token } = await orgToken(organization.id, user.id, { projectIds: [project.id] });
    const ctx = await resolveOk(`Bearer ${token}`);
    expect(ctx.fullOrganizations.has(organization.id)).toBe(true);
  });

  it('returns ok with no projects for a token that reaches none', async () => {
    const { user, organization } = await createTestContext();
    const { token } = await orgToken(organization.id, user.id, { projectIds: [] });
    const r = await resolveMcpCredential({
      apiKeyHeader: undefined,
      authorizationHeader: `Bearer ${token}`,
      ...base,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.context.projects).toEqual([]);
    expect(r.context.fullOrganizations.size).toBe(0);
  });

  it('spans organizations for a personal token and marks fully covered ones', async () => {
    const user = await createTestUser();
    const orgA = await createTestOrganization({ ownerId: user.id });
    const orgB = await createTestOrganization({ ownerId: user.id });
    const a1 = await createTestProject({ organizationId: orgA.id, userId: user.id });
    await createTestProject({ organizationId: orgB.id, userId: user.id });
    await createTestProject({ organizationId: orgB.id, userId: user.id });
    const { token } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId: user.id,
      createdBy: user.id,
      name: 'p',
      scopes: ['alerts'],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });
    const ctx = await resolveOk(`Bearer ${token}`);
    expect(ctx.projects).toHaveLength(3);
    expect(ctx.projects.map((p) => p.id)).toContain(a1.id);
    expect(ctx.fullOrganizations.has(orgA.id)).toBe(true);
    expect(ctx.fullOrganizations.has(orgB.id)).toBe(true);
  });

  it('carries writeScopes and a user owner for a personal token', async () => {
    const user = await createTestUser();
    const org = await createTestOrganization({ ownerId: user.id });
    await createTestProject({ organizationId: org.id, userId: user.id });
    const { token } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId: user.id,
      createdBy: user.id,
      name: 'w',
      scopes: ['alerts'],
      writeScopes: ['alerts'],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });
    const ctx = await resolveOk(`Bearer ${token}`);
    expect([...ctx.writeScopes]).toEqual(['alerts']);
    expect(ctx.owner).toEqual({ type: 'user', userId: user.id });
  });

  it('does not mark an organization full for a personal token limited to one of its projects', async () => {
    const user = await createTestUser();
    const org = await createTestOrganization({ ownerId: user.id });
    const p1 = await createTestProject({ organizationId: org.id, userId: user.id });
    await createTestProject({ organizationId: org.id, userId: user.id });
    const { token } = await accessTokensService.create({
      ownerType: 'user',
      organizationId: null,
      userId: user.id,
      createdBy: user.id,
      name: 'p',
      scopes: ['logs'],
      allProjects: false,
      projectIds: [p1.id],
      expiresAt: null,
    });
    const ctx = await resolveOk(`Bearer ${token}`);
    expect(ctx.projects.map((p) => p.id)).toEqual([p1.id]);
    expect(ctx.fullOrganizations.has(org.id)).toBe(false);
  });
});

function ctxWith(
  projects: Array<{ id: string; name: string }>,
  scopes: Array<'logs' | 'traces' | 'alerts'>,
): McpAccessContext {
  return {
    credential: 'access_token',
    credentialId: 'c',
    projects: projects.map((p) => ({ ...p, organizationId: 'o' })),
    scopes: new Set(scopes),
    writeScopes: new Set(),
    owner: { type: 'organization', organizationId: 'o' },
    fullOrganizations: new Set(),
  };
}

describe('pickProject', () => {
  it('returns the only project when no id is given', () => {
    const ctx = ctxWith([{ id: 'p1', name: 'One' }], ['logs']);
    expect(pickProject(ctx, undefined).id).toBe('p1');
  });

  it('lists id and name of every project when several are reachable', () => {
    const ctx = ctxWith([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }], ['logs']);
    expect(() => pickProject(ctx, undefined)).toThrow(McpToolError);
    expect(() => pickProject(ctx, undefined)).toThrow(/p1 \(One\).*p2 \(Two\)/);
  });

  it('says the credential reaches no projects when empty', () => {
    const ctx = ctxWith([], ['logs']);
    expect(() => pickProject(ctx, undefined)).toThrow(/no projects/);
  });

  it('returns the requested project when reachable', () => {
    const ctx = ctxWith([{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }], ['logs']);
    expect(pickProject(ctx, 'p2').name).toBe('Two');
  });

  it('gives the same error for an unknown id as for any non-reachable id', () => {
    const ctx = ctxWith([{ id: 'p1', name: 'One' }], ['logs']);
    expect(() => pickProject(ctx, 'nope')).toThrow('Project not found or not accessible');
    expect(() => pickProject(ctx, 'nope')).toThrow(McpToolError);
  });
});

describe('requireScope', () => {
  it('passes when the scope is present', () => {
    expect(() => requireScope(ctxWith([], ['logs']), 'logs')).not.toThrow();
  });

  it('throws a tool error when the scope is missing', () => {
    const ctx = ctxWith([], ['logs', 'traces']);
    expect(() => requireScope(ctx, 'alerts')).toThrow(McpToolError);
    expect(() => requireScope(ctx, 'alerts')).toThrow('This credential does not have the alerts data kind');
  });
});

describe('requireWrite', () => {
  it('passes with the write scope and throws without it', () => {
    const ctx: McpAccessContext = { ...ctxWith([], ['alerts']), writeScopes: new Set(['alerts']) };
    expect(() => requireWrite(ctx, 'alerts')).not.toThrow();
    expect(() => requireWrite(ctx, 'logs')).toThrow(
      'This credential cannot write logs. Create an access token with read and write for logs.',
    );
  });
});

function ctxIn(
  projects: Array<{ id: string; organizationId: string }>,
  full: string[] = [],
): McpAccessContext {
  return {
    ...ctxWith([], ['logs']),
    projects: projects.map((p) => ({ ...p, name: p.id })),
    fullOrganizations: new Set(full),
  };
}

describe('pickOrganization', () => {
  it('returns the only organization, lists several, rejects unknown', () => {
    const one = ctxIn([{ id: 'p1', organizationId: 'o1' }, { id: 'p2', organizationId: 'o1' }]);
    expect(pickOrganization(one, undefined)).toBe('o1');
    expect(pickOrganization(one, 'o1')).toBe('o1');
    const two = ctxIn([{ id: 'p1', organizationId: 'o1' }, { id: 'p2', organizationId: 'o2' }]);
    expect(() => pickOrganization(two, undefined)).toThrow('organizationId is required. This credential reaches: o1, o2');
    expect(() => pickOrganization(two, 'o3')).toThrow('Organization not found or not accessible');
    expect(() => pickOrganization(two, 'o3')).toThrow(McpToolError);
  });
});

describe('requireFullOrganization', () => {
  it('requires full reach', () => {
    expect(() => requireFullOrganization(ctxIn([], ['o1']), 'o1', 'Org-wide rules')).not.toThrow();
    expect(() => requireFullOrganization(ctxIn([]), 'o1', 'Org-wide rules')).toThrow(
      'Org-wide rules needs a credential that reaches every project of the organization',
    );
  });
});

describe('assertItemReachable', () => {
  const ctx = ctxIn([{ id: 'p1', organizationId: 'o1' }], []);
  const full = ctxIn([{ id: 'p1', organizationId: 'o1' }], ['o1']);
  it('rejects another organization', () => {
    expect(() => assertItemReachable(ctx, { organizationId: 'o2', projectId: 'p1' }, 'Rule')).toThrow(
      'Rule not found or not accessible',
    );
  });
  it('rejects another project of a reached organization', () => {
    expect(() => assertItemReachable(ctx, { organizationId: 'o1', projectId: 'p9' }, 'Rule')).toThrow(
      'Rule not found or not accessible',
    );
  });
  it('rejects an org-wide item on partial reach', () => {
    expect(() => assertItemReachable(ctx, { organizationId: 'o1', projectId: null }, 'Rule')).toThrow(
      'Rule not found or not accessible',
    );
  });
  it('accepts an org-wide item on full reach and a reachable project item', () => {
    expect(() => assertItemReachable(full, { organizationId: 'o1', projectId: null }, 'Rule')).not.toThrow();
    expect(() => assertItemReachable(ctx, { organizationId: 'o1', projectId: 'p1' }, 'Rule')).not.toThrow();
  });
});
