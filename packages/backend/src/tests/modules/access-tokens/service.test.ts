import { describe, it, expect } from 'vitest';
import crypto from 'crypto';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import {
  createTestContext,
  createTestUser,
  createTestOrganization,
  createTestProject,
} from '../../helpers/index.js';

type CreateInput = Parameters<typeof accessTokensService.create>[0];

function orgInput(organizationId: string, createdBy: string, over: Partial<CreateInput> = {}): CreateInput {
  return {
    ownerType: 'organization',
    organizationId,
    userId: null,
    createdBy,
    name: 'org token',
    scopes: ['logs'],
    allProjects: false,
    projectIds: [],
    expiresAt: null,
    ...over,
  };
}

function userInput(userId: string, over: Partial<CreateInput> = {}): CreateInput {
  return {
    ownerType: 'user',
    organizationId: null,
    userId,
    createdBy: userId,
    name: 'personal token',
    scopes: ['logs', 'traces'],
    allProjects: false,
    projectIds: [],
    expiresAt: null,
    ...over,
  };
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

describe('AccessTokensService', () => {
  describe('create', () => {
    it('returns an lta_ token, stores only its hash, and never leaks the hash in the DTO', async () => {
      const { user, organization, project } = await createTestContext();
      const { token, record } = await accessTokensService.create(
        orgInput(organization.id, user.id, { projectIds: [project.id] }),
      );

      expect(token).toMatch(/^lta_[0-9a-f]{64}$/);
      expect(record.tokenPrefix).toBe(token.slice(0, 10));
      expect(JSON.stringify(record)).not.toContain(sha256(token));
      expect(record).not.toHaveProperty('tokenHash');
      expect(record).not.toHaveProperty('token_hash');
      expect(record.projects).toEqual([{ id: project.id, name: project.name }]);

      const row = await db
        .selectFrom('access_tokens')
        .select(['token_hash', 'token_prefix'])
        .where('id', '=', record.id)
        .executeTakeFirstOrThrow();
      expect(row.token_hash).toBe(sha256(token));
      expect(row.token_hash).not.toBe(token);
      expect(row.token_prefix).toBe(token.slice(0, 10));
    });
  });

  describe('writeScopes', () => {
    it('stores write scopes, lists them in the DTO and returns them from verify', async () => {
      const { user, organization } = await createTestContext();
      const { token, record } = await accessTokensService.create(
        orgInput(organization.id, user.id, {
          scopes: ['alerts', 'errors', 'logs'],
          writeScopes: ['errors'],
          allProjects: true,
        }),
      );
      expect(record.writeScopes).toEqual(['errors']);
      const listed = await accessTokensService.listForOrganization(organization.id);
      expect(listed[0].writeScopes).toEqual(['errors']);
      const verified = await accessTokensService.verify(token);
      expect(verified?.writeScopes).toEqual(['errors']);
    });

    it('defaults to no write scopes', async () => {
      const { user, organization } = await createTestContext();
      const { record } = await accessTokensService.create(
        orgInput(organization.id, user.id, { allProjects: true }),
      );
      expect(record.writeScopes).toEqual([]);
    });
  });

  describe('verify', () => {
    it('returns the record for a valid token', async () => {
      const { user, organization, project } = await createTestContext();
      const { token, record } = await accessTokensService.create(
        orgInput(organization.id, user.id, { scopes: ['logs', 'alerts'], projectIds: [project.id] }),
      );
      const verified = await accessTokensService.verify(token);
      expect(verified).toEqual({
        id: record.id,
        ownerType: 'organization',
        organizationId: organization.id,
        userId: null,
        scopes: ['logs', 'alerts'],
        writeScopes: [],
        allProjects: false,
      });
    });

    it('returns null for unknown, wrong prefix, revoked and expired tokens', async () => {
      const { user, organization, project } = await createTestContext();
      expect(await accessTokensService.verify(`lta_${'a'.repeat(64)}`)).toBeNull();
      expect(await accessTokensService.verify(`lp_${'a'.repeat(64)}`)).toBeNull();

      const revoked = await accessTokensService.create(
        orgInput(organization.id, user.id, { projectIds: [project.id] }),
      );
      expect(await accessTokensService.revokeForOrganization(revoked.record.id, organization.id)).toBe(true);
      expect(await accessTokensService.verify(revoked.token)).toBeNull();

      const expired = await accessTokensService.create(
        orgInput(organization.id, user.id, { projectIds: [project.id] }),
      );
      await db
        .updateTable('access_tokens')
        .set({ expires_at: new Date(Date.now() - 1) })
        .where('id', '=', expired.record.id)
        .execute();
      expect(await accessTokensService.verify(expired.token)).toBeNull();
    });

    it('returns null for a personal token whose user is disabled', async () => {
      const user = await createTestUser();
      const { token } = await accessTokensService.create(userInput(user.id, { allProjects: true }));
      expect(await accessTokensService.verify(token)).not.toBeNull();
      await db.updateTable('users').set({ disabled: true }).where('id', '=', user.id).execute();
      expect(await accessTokensService.verify(token)).toBeNull();
    });

    it('debounces last_used_at writes', async () => {
      const { user, organization, project } = await createTestContext();
      const { token, record } = await accessTokensService.create(
        orgInput(organization.id, user.id, { projectIds: [project.id] }),
      );
      await accessTokensService.verify(token);
      await new Promise((r) => setTimeout(r, 100));
      const first = await db
        .selectFrom('access_tokens').select('last_used_at').where('id', '=', record.id).executeTakeFirstOrThrow();
      expect(first.last_used_at).not.toBeNull();

      await accessTokensService.verify(token);
      await new Promise((r) => setTimeout(r, 100));
      const second = await db
        .selectFrom('access_tokens').select('last_used_at').where('id', '=', record.id).executeTakeFirstOrThrow();
      expect(second.last_used_at!.getTime()).toBe(first.last_used_at!.getTime());
    });
  });

  describe('resolveProjects (organization token)', () => {
    it('returns selected projects and drops soft-deleted ones', async () => {
      const { user, organization, project } = await createTestContext();
      const second = await createTestProject({ organizationId: organization.id, userId: user.id });
      await createTestProject({ organizationId: organization.id, userId: user.id });
      const { token } = await accessTokensService.create(
        orgInput(organization.id, user.id, { projectIds: [project.id, second.id] }),
      );
      const verified = (await accessTokensService.verify(token))!;
      const ids = (await accessTokensService.resolveProjects(verified)).map((p) => p.id).sort();
      expect(ids).toEqual([project.id, second.id].sort());

      await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', second.id).execute();
      const after = await accessTokensService.resolveProjects(verified);
      expect(after.map((p) => p.id)).toEqual([project.id]);
      expect(after[0]).toEqual({ id: project.id, name: project.name, organizationId: organization.id });
    });

    it('allProjects includes projects created later', async () => {
      const { user, organization, project } = await createTestContext();
      const { token } = await accessTokensService.create(
        orgInput(organization.id, user.id, { allProjects: true }),
      );
      const verified = (await accessTokensService.verify(token))!;
      const later = await createTestProject({ organizationId: organization.id, userId: user.id });
      const ids = (await accessTokensService.resolveProjects(verified)).map((p) => p.id).sort();
      expect(ids).toEqual([project.id, later.id].sort());
    });

    it('never returns a project of another organization', async () => {
      const { user, organization, project } = await createTestContext();
      const other = await createTestContext();
      const { token } = await accessTokensService.create(
        orgInput(organization.id, user.id, { projectIds: [project.id, other.project.id] }),
      );
      const verified = (await accessTokensService.verify(token))!;
      const ids = (await accessTokensService.resolveProjects(verified)).map((p) => p.id);
      expect(ids).toEqual([project.id]);
    });
  });

  describe('resolveProjects (personal token)', () => {
    it('returns selected projects and none once the membership is gone', async () => {
      const { user, organization, project } = await createTestContext();
      const { token } = await accessTokensService.create(userInput(user.id, { projectIds: [project.id] }));
      const verified = (await accessTokensService.verify(token))!;
      expect((await accessTokensService.resolveProjects(verified)).map((p) => p.id)).toEqual([project.id]);

      await db
        .deleteFrom('organization_members')
        .where('user_id', '=', user.id)
        .where('organization_id', '=', organization.id)
        .execute();
      expect(await accessTokensService.resolveProjects(verified)).toEqual([]);
    });

    it('allProjects spans member organizations and excludes others', async () => {
      const user = await createTestUser();
      const orgA = await createTestOrganization({ ownerId: user.id, slug: `a-${Date.now()}` });
      const orgB = await createTestOrganization({ ownerId: user.id, slug: `b-${Date.now()}` });
      const outsider = await createTestContext();
      const pA = await createTestProject({ organizationId: orgA.id, userId: user.id });
      const pB = await createTestProject({ organizationId: orgB.id, userId: user.id });

      const { token } = await accessTokensService.create(userInput(user.id, { allProjects: true }));
      const verified = (await accessTokensService.verify(token))!;
      const ids = (await accessTokensService.resolveProjects(verified)).map((p) => p.id).sort();
      expect(ids).toEqual([pA.id, pB.id].sort());
      expect(ids).not.toContain(outsider.project.id);
    });
  });

  describe('revoke', () => {
    it('refuses another organization and leaves the token valid', async () => {
      const { user, organization, project } = await createTestContext();
      const other = await createTestOrganization();
      const { token, record } = await accessTokensService.create(
        orgInput(organization.id, user.id, { projectIds: [project.id] }),
      );
      expect(await accessTokensService.revokeForOrganization(record.id, other.id)).toBe(false);
      expect(await accessTokensService.verify(token)).not.toBeNull();
      expect(await accessTokensService.revokeForOrganization(record.id, organization.id)).toBe(true);
      expect(await accessTokensService.revokeForOrganization(record.id, organization.id)).toBe(false);
    });

    it('revokeForUser refuses another user', async () => {
      const user = await createTestUser();
      const other = await createTestUser();
      const { token, record } = await accessTokensService.create(userInput(user.id, { allProjects: true }));
      expect(await accessTokensService.revokeForUser(record.id, other.id)).toBe(false);
      expect(await accessTokensService.verify(token)).not.toBeNull();
      expect(await accessTokensService.revokeForUser(record.id, user.id)).toBe(true);
      expect(await accessTokensService.verify(token)).toBeNull();
    });
  });

  describe('DTO project disclosure', () => {
    it('org token DTOs exclude a foreign project in create and list', async () => {
      const { user, organization, project } = await createTestContext();
      const other = await createTestContext();
      const { record } = await accessTokensService.create(
        orgInput(organization.id, user.id, { projectIds: [project.id, other.project.id] }),
      );
      expect(record.projects).toEqual([{ id: project.id, name: project.name }]);
      const list = await accessTokensService.listForOrganization(organization.id);
      expect(list[0].projects).toEqual([{ id: project.id, name: project.name }]);
      expect(JSON.stringify(list)).not.toContain(other.project.name);
    });

    it('personal token DTOs exclude foreign projects and projects of a left org', async () => {
      const { user, project } = await createTestContext();
      const other = await createTestContext();
      const left = await createTestOrganization({ ownerId: other.user.id, slug: `left-${Date.now()}` });
      await db
        .insertInto('organization_members')
        .values({ user_id: user.id, organization_id: left.id, role: 'member' })
        .execute();
      const leftProject = await createTestProject({ organizationId: left.id, userId: other.user.id });

      const { record } = await accessTokensService.create(
        userInput(user.id, { projectIds: [project.id, other.project.id, leftProject.id] }),
      );
      expect(record.projects.map((p) => p.id).sort()).toEqual([project.id, leftProject.id].sort());

      await db
        .deleteFrom('organization_members')
        .where('user_id', '=', user.id)
        .where('organization_id', '=', left.id)
        .execute();
      const list = await accessTokensService.listForUser(user.id);
      expect(list[0].projects).toEqual([{ id: project.id, name: project.name }]);
      expect(JSON.stringify(list)).not.toContain(other.project.name);
      expect(JSON.stringify(list)).not.toContain(leftProject.name);
    });
  });

  describe('createdBy', () => {
    it('names the creator of an organization token, falls back to email, and is null after deletion', async () => {
      const { organization } = await createTestContext();
      const creator = await createTestUser({ email: `creator-${Date.now()}@example.com`, name: 'Ada' });
      await db.insertInto('organization_members').values({ user_id: creator.id, organization_id: organization.id, role: 'admin' }).execute();
      const { record } = await accessTokensService.create(orgInput(organization.id, creator.id, { allProjects: true }));
      expect(record.createdBy).toEqual({ id: creator.id, name: 'Ada' });

      await db.updateTable('users').set({ name: '  ' }).where('id', '=', creator.id).execute();
      const [blank] = await accessTokensService.listForOrganization(organization.id);
      expect(blank.createdBy).toEqual({ id: creator.id, name: creator.email });

      await db.deleteFrom('organization_members').where('user_id', '=', creator.id).execute();
      await db.deleteFrom('users').where('id', '=', creator.id).execute();
      const [gone] = await accessTokensService.listForOrganization(organization.id);
      expect(gone.createdBy).toBeNull();
    });

    it('is null on personal tokens', async () => {
      const { user } = await createTestContext();
      const { record } = await accessTokensService.create(userInput(user.id, { allProjects: true }));
      expect(record.createdBy).toBeNull();
    });
  });

  describe('listing and counting', () => {
    it('does not count expired tokens toward the organization total', async () => {
      const { user, organization } = await createTestContext();
      await accessTokensService.create(orgInput(organization.id, user.id, { allProjects: true }));
      const dying = await accessTokensService.create(
        orgInput(organization.id, user.id, { allProjects: true, expiresAt: new Date(Date.now() + 3_600_000) }),
      );
      expect(await accessTokensService.countForOrganization(organization.id)).toBe(2);
      await db
        .updateTable('access_tokens')
        .set({ expires_at: new Date(Date.now() - 1000) })
        .where('id', '=', dying.record.id)
        .execute();
      expect(await accessTokensService.countForOrganization(organization.id)).toBe(1);
    });

    it('lists non-revoked tokens newest first and counts only live org tokens', async () => {
      const { user, organization, project } = await createTestContext();
      const a = await accessTokensService.create(orgInput(organization.id, user.id, { name: 'a', projectIds: [project.id] }));
      const b = await accessTokensService.create(orgInput(organization.id, user.id, { name: 'b', allProjects: true }));
      const c = await accessTokensService.create(orgInput(organization.id, user.id, { name: 'c', allProjects: true }));
      await accessTokensService.create(userInput(user.id, { allProjects: true }));
      await accessTokensService.revokeForOrganization(c.record.id, organization.id);

      expect(await accessTokensService.countForOrganization(organization.id)).toBe(2);
      const list = await accessTokensService.listForOrganization(organization.id);
      expect(list.map((t) => t.name)).toEqual(['b', 'a']);
      expect(list[1].projects).toEqual([{ id: project.id, name: project.name }]);
      expect(list.every((t) => t.id !== c.record.id)).toBe(true);
      expect(b.record.allProjects).toBe(true);
      expect(a.record.projects).toHaveLength(1);

      const mine = await accessTokensService.listForUser(user.id);
      expect(mine.map((t) => t.ownerType)).toEqual(['user']);
    });
  });
});
