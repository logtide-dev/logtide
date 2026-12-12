/**
 * api.orgs members and slug lookup against the REAL app (same builder server.ts uses).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../database/index.js';
import { reservoirReady } from '../../database/reservoir.js';
import { build } from '../../server.js';
import { capabilities } from '../../capabilities/index.js';
import { initExtensions } from '../../extensions/runtime.js';
import { OwnerProtectedError } from '../../extensions/types.js';
import type { ExtensionApi } from '../../extensions/types.js';
import { createTestSession } from '../helpers/auth.js';
import { createTestOrganization, createTestUser } from '../helpers/factories.js';

const uniqueEmail = (tag: string) => `ext-mem-${tag}-${crypto.randomUUID()}@example.com`;
const uniqueSlug = (tag: string) => `ext-mem-${tag}-${crypto.randomUUID().slice(0, 8)}`;
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('api.orgs members and slug', () => {
  let app: FastifyInstance;
  let api: ExtensionApi;

  beforeAll(async () => {
    await reservoirReady;
    let captured: ExtensionApi | undefined;
    const extensions = await initExtensions(
      [{ name: 'fixture', apiVersion: 1, register: (a) => void (captured = a) }],
      'server'
    );
    api = captured!;
    app = await build({ logger: false, extensions });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const makeOrg = (tag: string) => createTestOrganization({ name: `Org ${tag}`, slug: uniqueSlug(tag) });
  const makeUser = (tag: string) => createTestUser({ email: uniqueEmail(tag) });

  async function visibleOrgIds(userId: string): Promise<string[]> {
    const { token } = await createTestSession(userId);
    const res = await app.inject({ method: 'GET', url: '/api/v1/organizations', headers: bearer(token) });
    expect(res.statusCode).toBe(200);
    return res.json().organizations.map((o: { id: string }) => o.id);
  }

  async function roleOf(orgId: string, userId: string) {
    const row = await db
      .selectFrom('organization_members')
      .select('role')
      .where('organization_id', '=', orgId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    return row?.role;
  }

  async function auditFor(orgId: string, action: string, userId: string) {
    return db
      .selectFrom('audit_log')
      .selectAll()
      .where('organization_id', '=', orgId)
      .where('action', '=', action)
      .where('resource_id', '=', (
        await db
          .selectFrom('organization_members')
          .select('id')
          .where('organization_id', '=', orgId)
          .where('user_id', '=', userId)
          .executeTakeFirst()
      )?.id ?? crypto.randomUUID())
      .execute();
  }

  describe('getBySlug', () => {
    it('finds an org by exact slug and returns null for an unknown one', async () => {
      const org = await makeOrg('slug');
      expect(await api.orgs.getBySlug(org.slug)).toEqual({ id: org.id, name: org.name, slug: org.slug });
      expect(await api.orgs.getBySlug(`${org.slug}-nope`)).toBeNull();
      expect(await api.orgs.getBySlug(org.slug.toUpperCase())).toBeNull();
    });
  });

  describe('listMembers', () => {
    it('lists owner, admin and member with email and name', async () => {
      const org = await makeOrg('list');
      const admin = await makeUser('list-admin');
      const member = await makeUser('list-member');
      // Member joins before the admin: order is by role, not by join time.
      await api.orgs.addMember(org.id, member.id, 'member');
      await api.orgs.addMember(org.id, admin.id, 'admin');
      const list = await api.orgs.listMembers(org.id);
      expect(list).toHaveLength(3);
      expect(list.map((m) => m.role)).toEqual(['owner', 'admin', 'member']);
      const m = list.find((x) => x.userId === member.id)!;
      expect(m).toEqual({ userId: member.id, email: member.email, name: 'Test User', role: 'member' });
    });

    it('returns [] for a malformed or unknown org id', async () => {
      expect(await api.orgs.listMembers('nope')).toEqual([]);
      expect(await api.orgs.listMembers(crypto.randomUUID())).toEqual([]);
    });
  });

  describe('addMember', () => {
    it('adds a member who then sees the org, and never changes an existing role', async () => {
      const org = await makeOrg('add');
      const user = await makeUser('add');
      expect(await visibleOrgIds(user.id)).not.toContain(org.id);

      expect(await api.orgs.addMember(org.id, user.id, 'member')).toEqual({ added: true, role: 'member' });
      expect(await visibleOrgIds(user.id)).toContain(org.id);

      expect(await api.orgs.addMember(org.id, user.id, 'admin')).toEqual({ added: false, role: 'member' });
      expect(await roleOf(org.id, user.id)).toBe('member');
    });

    it('refuses a new member over members.max but keeps an existing one idempotent', async () => {
      const org = await makeOrg('add-limit');
      await db
        .insertInto('organization_entitlements')
        .values({ organization_id: org.id, capability: 'members.max', enabled: null, limit_value: 1 })
        .execute();
      capabilities.invalidate(org.id);
      const user = await makeUser('add-limit');
      await expect(api.orgs.addMember(org.id, user.id, 'member')).rejects.toMatchObject({
        code: 'capability.members.max.limit_reached',
      });
      expect(await roleOf(org.id, user.id)).toBeUndefined();
      expect(await api.orgs.addMember(org.id, org.owner_id, 'member')).toEqual({ added: false, role: 'owner' });
    });

    it('reports the existing owner role without touching it', async () => {
      const org = await makeOrg('add-owner');
      expect(await api.orgs.addMember(org.id, org.owner_id, 'member')).toEqual({ added: false, role: 'owner' });
      expect(await roleOf(org.id, org.owner_id)).toBe('owner');
    });

    it('throws for unknown or malformed org or user', async () => {
      const org = await makeOrg('add-bad');
      const user = await makeUser('add-bad');
      await expect(api.orgs.addMember(crypto.randomUUID(), user.id, 'member')).rejects.toThrow();
      await expect(api.orgs.addMember('nope', user.id, 'member')).rejects.toThrow();
      await expect(api.orgs.addMember(org.id, crypto.randomUUID(), 'member')).rejects.toThrow();
      await expect(api.orgs.addMember(org.id, 'nope', 'member')).rejects.toThrow();
    });

    it('rejects the owner role with a TypeError', async () => {
      const org = await makeOrg('add-role');
      const user = await makeUser('add-role');
      await expect(api.orgs.addMember(org.id, user.id, 'owner' as never)).rejects.toBeInstanceOf(TypeError);
      expect(await roleOf(org.id, user.id)).toBeUndefined();
    });

    it('succeeds for a user who reached their organization limit', async () => {
      const full = await makeUser('add-limit');
      await db.updateTable('users').set({ max_organizations: 1 }).where('id', '=', full.id).execute();
      await createTestOrganization({ slug: uniqueSlug('own'), ownerId: full.id });
      const other = await makeOrg('add-limit');
      expect(await api.orgs.addMember(other.id, full.id, 'member')).toEqual({ added: true, role: 'member' });
      expect(await visibleOrgIds(full.id)).toContain(other.id);
    });

    it('audits the change with a system actor', async () => {
      const org = await makeOrg('add-audit');
      const user = await makeUser('add-audit');
      await api.orgs.addMember(org.id, user.id, 'admin');
      const rows = await auditFor(org.id, 'user.added', user.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_type: 'system',
        user_email: 'ext:fixture',
        resource_type: 'organization_member',
      });
      expect(rows[0].metadata).toMatchObject({ role: 'admin', extension: 'fixture' });

      // A no-op add records nothing more.
      await api.orgs.addMember(org.id, user.id, 'admin');
      expect(await auditFor(org.id, 'user.added', user.id)).toHaveLength(1);
    });
  });

  describe('setMemberRole', () => {
    it('changes the role, reports no change for same role or non-member, and audits', async () => {
      const org = await makeOrg('role');
      const user = await makeUser('role');
      const stranger = await makeUser('role-stranger');
      await api.orgs.addMember(org.id, user.id, 'member');

      expect(await api.orgs.setMemberRole(org.id, user.id, 'admin')).toEqual({ changed: true });
      expect(await roleOf(org.id, user.id)).toBe('admin');
      expect(await api.orgs.setMemberRole(org.id, user.id, 'admin')).toEqual({ changed: false });
      expect(await api.orgs.setMemberRole(org.id, stranger.id, 'admin')).toEqual({ changed: false });
      expect(await api.orgs.setMemberRole('nope', user.id, 'admin')).toEqual({ changed: false });

      const rows = await auditFor(org.id, 'user.role_changed', user.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actor_type: 'system', user_email: 'ext:fixture' });
      expect(rows[0].metadata).toMatchObject({ role: 'admin', extension: 'fixture' });
    });

    it('rejects the owner role with a TypeError', async () => {
      const org = await makeOrg('role-bad');
      const user = await makeUser('role-bad');
      await api.orgs.addMember(org.id, user.id, 'member');
      await expect(api.orgs.setMemberRole(org.id, user.id, 'owner' as never)).rejects.toBeInstanceOf(TypeError);
      expect(await roleOf(org.id, user.id)).toBe('member');
    });
  });

  describe('removeMember', () => {
    it('removes a member who then no longer sees the org, and audits', async () => {
      const org = await makeOrg('rm');
      const user = await makeUser('rm');
      const stranger = await makeUser('rm-stranger');
      await api.orgs.addMember(org.id, user.id, 'member');
      expect(await visibleOrgIds(user.id)).toContain(org.id);
      const memberRow = await db
        .selectFrom('organization_members')
        .select('id')
        .where('organization_id', '=', org.id)
        .where('user_id', '=', user.id)
        .executeTakeFirstOrThrow();

      expect(await api.orgs.removeMember(org.id, user.id)).toEqual({ removed: true });
      expect(await visibleOrgIds(user.id)).not.toContain(org.id);
      expect(await api.orgs.removeMember(org.id, user.id)).toEqual({ removed: false });
      expect(await api.orgs.removeMember(org.id, stranger.id)).toEqual({ removed: false });
      expect(await api.orgs.removeMember('nope', user.id)).toEqual({ removed: false });

      const rows = await db
        .selectFrom('audit_log')
        .selectAll()
        .where('organization_id', '=', org.id)
        .where('action', '=', 'user.removed')
        .where('resource_id', '=', memberRow.id)
        .execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actor_type: 'system', user_email: 'ext:fixture' });
    });
  });

  describe('owner protection', () => {
    it('refuses to demote or remove the owner and leaves the row unchanged', async () => {
      const org = await makeOrg('owner');
      await expect(api.orgs.setMemberRole(org.id, org.owner_id, 'member')).rejects.toBeInstanceOf(
        OwnerProtectedError
      );
      await expect(api.orgs.removeMember(org.id, org.owner_id)).rejects.toBeInstanceOf(OwnerProtectedError);
      expect(await roleOf(org.id, org.owner_id)).toBe('owner');
      const audit = await db
        .selectFrom('audit_log')
        .select('id')
        .where('organization_id', '=', org.id)
        .execute();
      expect(audit).toHaveLength(0);
      expect(new OwnerProtectedError().name).toBe('OwnerProtectedError');
    });
  });
});
