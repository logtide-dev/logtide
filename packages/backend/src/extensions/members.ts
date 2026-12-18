import { sql } from 'kysely';
import { db } from '../database/index.js';
import { auditLogService } from '../modules/audit-log/service.js';
import { OrganizationsService } from '../modules/organizations/service.js';
import { invitationsService } from '../modules/invitations/service.js';
import { context } from '@logtide/shared/context';
import { assertWithinLimit, withLimitLockWhenCapped } from '../capabilities/index.js';
import { UUID_RE } from './auth.js';
import { OwnerProtectedError } from './types.js';
import type { ExtensionMemberRole, ExtensionOrgs } from './types.js';
import type { OrgRole } from '@logtide/shared';

// Malformed ids are answered like missing ones (never a Postgres cast error).
const ORGS_GET_MANY_MAX = 500;
const ORGS_LIST_INACTIVE_DEFAULT = 200;
const ORGS_LIST_INACTIVE_MAX = 500;

function assertRole(method: string, role: unknown): asserts role is ExtensionMemberRole {
  if (role !== 'admin' && role !== 'member') {
    throw new TypeError(`[Extensions] orgs.${method}(): role must be 'admin' or 'member'`);
  }
}

const organizationsService = new OrganizationsService();

const isId = (id: unknown): id is string => typeof id === 'string' && UUID_RE.test(id);

export function createExtensionOrgs(name: string): ExtensionOrgs {
  const actor = { type: 'system' as const, id: null, label: `ext:${name}` };

  return {
    async get(orgId) {
      if (!UUID_RE.test(orgId)) return null;
      const org = await db
        .selectFrom('organizations')
        .select(['id', 'name'])
        .where('id', '=', orgId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      return org ?? null;
    },
    async getMany(orgIds) {
      const ids = [...new Set(orgIds)];
      if (ids.length > ORGS_GET_MANY_MAX) {
        throw new RangeError(`[Extensions] orgs.getMany accepts at most ${ORGS_GET_MANY_MAX} ids`);
      }
      const valid = ids.filter((id) => typeof id === 'string' && UUID_RE.test(id));
      if (valid.length === 0) return [];
      const rows = await db
        .selectFrom('organizations')
        .innerJoin('users', 'users.id', 'organizations.owner_id')
        .select([
          'organizations.id',
          'organizations.name',
          'organizations.slug',
          'organizations.created_at',
          'users.id as ownerId',
          'users.email as ownerEmail',
        ])
        .where('organizations.id', 'in', valid)
        .where('organizations.deleted_at', 'is', null)
        .execute();
      const byId = new Map(rows.map((r) => [r.id, r]));
      return valid.flatMap((id) => {
        const r = byId.get(id);
        if (!r) return [];
        return [
          {
            id: r.id,
            name: r.name,
            slug: r.slug,
            createdAt: new Date(r.created_at as unknown as string | Date),
            owner: { userId: r.ownerId, email: r.ownerEmail },
          },
        ];
      });
    },
    async listOwnersAndAdmins(orgId) {
      if (!UUID_RE.test(orgId)) return [];
      const rows = await db
        .selectFrom('organization_members')
        .innerJoin('users', 'users.id', 'organization_members.user_id')
        .select(['users.id as userId', 'users.email', 'organization_members.role'])
        .where('organization_members.organization_id', '=', orgId)
        .where('organization_members.role', 'in', ['owner', 'admin'])
        .orderBy('organization_members.role', 'desc')
        .orderBy('users.email')
        .execute();
      return rows.map((r) => ({ userId: r.userId, email: r.email, role: r.role as 'owner' | 'admin' }));
    },

    async listInactive(input) {
      const before = input?.before;
      if (!(before instanceof Date) || Number.isNaN(before.getTime())) {
        throw new TypeError('[Extensions] orgs.listInactive(): before must be a valid Date');
      }
      const limit = input.limit ?? ORGS_LIST_INACTIVE_DEFAULT;
      if (!Number.isInteger(limit) || limit < 1) {
        throw new RangeError('[Extensions] orgs.listInactive(): limit must be a positive integer');
      }
      if (limit > ORGS_LIST_INACTIVE_MAX) {
        throw new RangeError(`[Extensions] orgs.listInactive accepts a limit of at most ${ORGS_LIST_INACTIVE_MAX}`);
      }
      if (input.afterId !== undefined && !isId(input.afterId)) {
        throw new TypeError('[Extensions] orgs.listInactive(): afterId must be an organization id');
      }

      let query = db
        .selectFrom('organizations')
        .leftJoin('organization_members', 'organization_members.organization_id', 'organizations.id')
        .leftJoin('users', 'users.id', 'organization_members.user_id')
        .select([
          'organizations.id',
          'organizations.name',
          'organizations.created_at',
          sql<Date | null>`MAX(users.last_login)`.as('last_member_login_at'),
        ])
        .where('organizations.created_at', '<', before)
        .where('organizations.deleted_at', 'is', null)
        .groupBy('organizations.id')
        .having(sql<boolean>`(MAX(users.last_login) IS NULL OR MAX(users.last_login) < ${before})`)
        .orderBy('organizations.id')
        .limit(limit);
      if (input.afterId !== undefined) {
        query = query.where('organizations.id', '>', input.afterId);
      }
      const rows = await query.execute();
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        createdAt: new Date(r.created_at as unknown as string | Date),
        lastMemberLoginAt: r.last_member_login_at ? new Date(r.last_member_login_at) : null,
      }));
    },

    async listForUser(userId) {
      if (!isId(userId)) return [];
      const rows = await db
        .selectFrom('organization_members')
        .select(['organization_id', 'role'])
        .where('user_id', '=', userId)
        .orderBy('organization_id')
        .execute();
      return rows.map((r) => ({ id: r.organization_id, role: r.role as OrgRole }));
    },

    async getBySlug(slug) {
      if (typeof slug !== 'string') return null;
      const org = await db
        .selectFrom('organizations')
        .select(['id', 'name', 'slug'])
        .where('slug', '=', slug)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      return org ?? null;
    },

    async listMembers(orgId) {
      if (!isId(orgId)) return [];
      const rows = await db
        .selectFrom('organization_members')
        .innerJoin('users', 'users.id', 'organization_members.user_id')
        .select(['users.id as userId', 'users.email', 'users.name', 'organization_members.role'])
        .where('organization_members.organization_id', '=', orgId)
        .orderBy(
          sql`CASE organization_members.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END`
        )
        .orderBy('organization_members.created_at')
        .orderBy('users.email')
        .execute();
      return rows.map((r) => ({ userId: r.userId, email: r.email, name: r.name, role: r.role }));
    },

    async addMember(orgId, userId, role) {
      assertRole('addMember', role);
      if (!isId(orgId) || !isId(userId)) {
        throw new Error('[Extensions] orgs.addMember(): unknown organization or user');
      }
      // Unknown org or user fails on the foreign keys. A user who is already a
      // member takes no seat; anyone else must fit under members.max.
      const insertMember = () =>
        db
          .insertInto('organization_members')
          .values({ organization_id: orgId, user_id: userId, role })
          .onConflict((oc) => oc.columns(['organization_id', 'user_id']).doNothing())
          .returning('id')
          .executeTakeFirst();

      const inserted = await withLimitLockWhenCapped(orgId, 'members.max', async () => {
        const existing = await organizationsService.getMemberRole(orgId, userId);
        if (!existing) {
          await context.runAsSystem('members:limit-check', async () => {
            await context.with({ organizationId: orgId }, async () => {
              await assertWithinLimit('members.max', await invitationsService.countSeats(orgId));
            });
          });
        }
        return insertMember();
      });

      if (!inserted) {
        const current = await organizationsService.getMemberRole(orgId, userId);
        if (!current) throw new Error('[Extensions] orgs.addMember(): membership vanished, retry');
        return { added: false, role: current };
      }
      await auditLogService.record({
        action: 'user.added',
        target: { type: 'organization_member', id: inserted.id },
        organizationId: orgId,
        actor,
        metadata: { role, extension: name },
      });
      return { added: true, role };
    },

    async setMemberRole(orgId, userId, role) {
      assertRole('setMemberRole', role);
      if (!isId(orgId) || !isId(userId)) return { changed: false };
      const member = await db
        .selectFrom('organization_members')
        .select(['id', 'role'])
        .where('organization_id', '=', orgId)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      if (!member) return { changed: false };
      if (member.role === 'owner') throw new OwnerProtectedError();
      if (member.role === role) return { changed: false };

      // The write itself refuses owner rows: a transfer between the read and now cannot slip through.
      const done = await organizationsService.applyMemberRole(orgId, member.id, userId, role, true, true);
      if (!done) throw new OwnerProtectedError();
      await auditLogService.record({
        action: 'user.role_changed',
        target: { type: 'organization_member', id: member.id },
        organizationId: orgId,
        actor,
        metadata: { role, extension: name },
      });
      return { changed: true };
    },

    async removeMember(orgId, userId) {
      if (!isId(orgId) || !isId(userId)) return { removed: false };
      const member = await db
        .selectFrom('organization_members')
        .select(['id', 'role'])
        .where('organization_id', '=', orgId)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      if (!member) return { removed: false };
      if (member.role === 'owner') throw new OwnerProtectedError();

      const done = await organizationsService.deleteMember(orgId, member.id, userId, true);
      if (!done) throw new OwnerProtectedError();
      await auditLogService.record({
        action: 'user.removed',
        target: { type: 'organization_member', id: member.id },
        organizationId: orgId,
        actor,
        metadata: { extension: name },
      });
      return { removed: true };
    },
  };
}
