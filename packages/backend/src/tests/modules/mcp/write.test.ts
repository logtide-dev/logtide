import { describe, it, expect } from 'vitest';
import { db } from '../../../database/index.js';
import { McpToolError, type McpAccessContext } from '../../../modules/mcp/access-context.js';
import {
  resolveActor,
  requireAdmin,
  requireUser,
  recordMcpWrite,
  checkWriteRate,
} from '../../../modules/mcp/write.js';
import { createTestUser, createTestOrganization } from '../../helpers/index.js';

function ctxOf(
  owner: McpAccessContext['owner'],
  credentialId = 'cred',
  orgIds: string[] = [],
): McpAccessContext {
  return {
    credential: owner.type === 'api_key' ? 'api_key' : 'access_token',
    credentialId,
    projects: orgIds.map((organizationId, i) => ({ id: `p${i}`, name: `p${i}`, organizationId })),
    scopes: new Set(),
    writeScopes: new Set(),
    owner,
    fullOrganizations: new Set(),
  };
}

describe('resolveActor', () => {
  it('gives an organization token admin without a user', async () => {
    const actor = await resolveActor(ctxOf({ type: 'organization', organizationId: 'o1' }, 'cred', ['o1']), 'o1');
    expect(actor).toEqual({ userId: null, role: 'admin' });
  });

  it('rejects an organization token for another organization', async () => {
    await expect(
      resolveActor(ctxOf({ type: 'organization', organizationId: 'o1' }, 'cred', ['o1']), 'o2'),
    ).rejects.toThrow('Organization not found or not accessible');
  });

  it('reads the live member role for a personal token', async () => {
    const owner = await createTestUser();
    const member = await createTestUser();
    const org = await createTestOrganization({ ownerId: owner.id });
    await db
      .insertInto('organization_members')
      .values({ organization_id: org.id, user_id: member.id, role: 'member' })
      .execute();
    const ctx = ctxOf({ type: 'user', userId: member.id }, 'cred', [org.id]);
    expect(await resolveActor(ctx, org.id)).toEqual({ userId: member.id, role: 'member' });

    await db
      .updateTable('organization_members')
      .set({ role: 'admin' })
      .where('organization_id', '=', org.id)
      .where('user_id', '=', member.id)
      .execute();
    expect(await resolveActor(ctx, org.id)).toEqual({ userId: member.id, role: 'admin' });

    expect(await resolveActor(ctxOf({ type: 'user', userId: owner.id }, 'cred', [org.id]), org.id)).toEqual({
      userId: owner.id,
      role: 'owner',
    });
  });

  it('rejects a removed member', async () => {
    const owner = await createTestUser();
    const member = await createTestUser();
    const org = await createTestOrganization({ ownerId: owner.id });
    const ctx = ctxOf({ type: 'user', userId: member.id }, 'cred', [org.id]);
    await expect(resolveActor(ctx, org.id)).rejects.toThrow('Organization not found or not accessible');
  });

  it('rejects an organization the token does not reach even if the user is admin there', async () => {
    const user = await createTestUser();
    const orgA = await createTestOrganization({ ownerId: user.id });
    const orgB = await createTestOrganization({ ownerId: user.id });
    await db.updateTable('organization_members').set({ role: 'admin' })
      .where('organization_id', '=', orgB.id).where('user_id', '=', user.id).execute();
    const ctx = ctxOf({ type: 'user', userId: user.id }, 'cred', [orgA.id]);
    expect((await resolveActor(ctx, orgA.id)).userId).toBe(user.id);
    await expect(resolveActor(ctx, orgB.id)).rejects.toThrow('Organization not found or not accessible');
  });

  it('never resolves an actor for an API key', async () => {
    await expect(resolveActor(ctxOf({ type: 'api_key' }, 'cred', ['o1']), 'o1')).rejects.toThrow(McpToolError);
  });
});

describe('requireAdmin and requireUser', () => {
  it('requireAdmin blocks members only', () => {
    expect(() => requireAdmin({ userId: 'u', role: 'member' }, 'Deleting rules')).toThrow(
      'Deleting rules needs an organization owner or admin',
    );
    expect(() => requireAdmin({ userId: 'u', role: 'admin' }, 'x')).not.toThrow();
    expect(() => requireAdmin({ userId: null, role: 'admin' }, 'x')).not.toThrow();
    expect(() => requireAdmin({ userId: 'u', role: 'owner' }, 'x')).not.toThrow();
  });

  it('requireUser returns the id or throws', () => {
    expect(requireUser({ userId: 'u1', role: 'member' }, 'Assigning')).toBe('u1');
    expect(() => requireUser({ userId: null, role: 'admin' }, 'Assigning')).toThrow(
      'Assigning is available to personal access tokens only',
    );
  });
});

describe('checkWriteRate', () => {
  it('throws on the 31st write within a minute and recovers after it', () => {
    const ctx = ctxOf({ type: 'api_key' }, `rate-${Math.random()}`);
    const t0 = 1_000_000;
    for (let i = 0; i < 30; i++) checkWriteRate(ctx, t0 + i);
    expect(() => checkWriteRate(ctx, t0 + 31)).toThrow('Write rate limit reached, retry in a minute');
    expect(() => checkWriteRate(ctx, t0 + 60_100)).not.toThrow();
  });

  it('counts per credential', () => {
    const a = ctxOf({ type: 'api_key' }, `a-${Math.random()}`);
    const b = ctxOf({ type: 'api_key' }, `b-${Math.random()}`);
    for (let i = 0; i < 30; i++) checkWriteRate(a, 5);
    expect(() => checkWriteRate(b, 5)).not.toThrow();
  });
});

describe('recordMcpWrite', () => {
  it('writes an audit row marked via mcp with the user as actor', async () => {
    const user = await createTestUser();
    const org = await createTestOrganization({ ownerId: user.id });
    const ctx = ctxOf({ type: 'user', userId: user.id }, 'tok-123');
    await recordMcpWrite(ctx, { userId: user.id, role: 'owner' }, {
      organizationId: org.id,
      action: 'rule.created',
      resourceType: 'alert_rule',
      resourceId: 'r1',
      metadata: { name: 'x' },
    });
    let row;
    for (let i = 0; i < 50 && !row; i++) {
      row = await db
        .selectFrom('audit_log')
        .selectAll()
        .where('organization_id', '=', org.id)
        .where('action', '=', 'rule.created')
        .executeTakeFirst();
      if (!row) await new Promise((r) => setTimeout(r, 50));
    }
    expect(row?.user_id).toBe(user.id);
    expect(row?.resource_type).toBe('alert_rule');
    expect(row?.metadata).toMatchObject({ name: 'x', via: 'mcp', accessTokenId: 'tok-123' });
  });
});
