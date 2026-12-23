import { sql, type Transaction } from 'kysely';
import { db } from '../../database/connection.js';
import type { Database } from '../../database/types.js';
import { notificationsService } from '../notifications/service.js';
import { auditLogService } from '../audit-log/service.js';
import { config } from '../../config/index.js';
import { withLimitLock } from '../../capabilities/limit-lock.js';
import { validateSlug, isConfiguredReservedSlug, INTERNAL_ORGANIZATION_SLUG } from '../../utils/slug.js';
import { CacheManager } from '../../utils/cache.js';
import { capabilities } from '../../capabilities/facade.js';
import { startOfUtcMonth } from '../../capabilities/month.js';
import {
  effectiveUserLimit,
  summarizeUserOrganizationLimits,
  type UserOrganizationLimits,
} from './user-limits.js';
import type { Organization, OrganizationMember, OrganizationMemberWithUser, OrganizationWithRole, OrgRole } from '@logtide/shared';
import { membershipRemoved } from '../streaming/access-watch.js';

export interface CreateOrganizationInput {
  userId: string;
  name: string;
  description?: string;
}

export interface UpdateOrganizationInput {
  name?: string;
  slug?: string;
  description?: string;
}

/** Thrown when a transfer would exceed the receiver's organization limit. */
export class OrganizationLimitError extends Error {
  constructor(public readonly max: number) {
    super('organization_limit_reached');
    this.name = 'OrganizationLimitError';
  }
}

/**
 * The owner of an organization that is not deleted. owner_id is null only
 * after the owner deleted the account, which deletes the organization too
 * (migration 099), and deleted organizations are never read here.
 */
function ownerOf(org: { owner_id: string | null }): string {
  return org.owner_id as string;
}

export class OrganizationsService {
  /**
   * Generate a slug from a name
   */
  private generateSlugFromName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .trim()
      .substring(0, 255);
  }

  /**
   * Find a unique slug by appending a number if needed
   */
  private async findUniqueSlug(baseSlug: string): Promise<string> {
    let slug = baseSlug;
    let counter = 1;

    while (true) {
      const existing = await db
        .selectFrom('organizations')
        .select('id')
        .where('slug', '=', slug)
        .executeTakeFirst();

      if (!existing && !isConfiguredReservedSlug(slug) && slug !== INTERNAL_ORGANIZATION_SLUG) {
        return slug;
      }

      // Append counter to make it unique
      slug = `${baseSlug}-${counter}`;
      counter++;
    }
  }

  /** Count organizations a user owns (owner_id), deleted ones waiting for the purge included. */
  async countOwnedOrganizations(userId: string): Promise<number> {
    // By owner, deleted ones included until the purge removes them: a delete
    // frees its slot only once its data is gone, so delete and create again
    // cannot go past the limit.
    const row = await db
      .selectFrom('organizations')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('owner_id', '=', userId)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /**
   * The organization limits in force for a user: the instance settings unless
   * an administrator set an override on the user. null = unlimited.
   */
  async getUserOrganizationCaps(
    userId: string
  ): Promise<{ maxOwned: number | null; maxCreationsPerMonth: number | null }> {
    const row = await db
      .selectFrom('users')
      .select(['max_organizations', 'max_organization_creations_per_month'])
      .where('id', '=', userId)
      .executeTakeFirst();
    return {
      maxOwned: effectiveUserLimit(row?.max_organizations, config.MAX_ORGANIZATIONS_PER_USER),
      maxCreationsPerMonth: effectiveUserLimit(
        row?.max_organization_creations_per_month,
        config.MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH
      ),
    };
  }

  /** Limits and current counts for a user, as shown in the UI and checked at creation. */
  async getUserOrganizationLimits(userId: string, now: Date = new Date()): Promise<UserOrganizationLimits> {
    const [caps, owned, createdThisMonth] = await Promise.all([
      this.getUserOrganizationCaps(userId),
      this.countOwnedOrganizations(userId),
      this.countCreationsSince(userId, startOfUtcMonth(now)),
    ]);
    return summarizeUserOrganizationLimits({ ...caps, owned, createdThisMonth });
  }

  /** Count organizations the user created since `since` (survives org deletion). */
  async countCreationsSince(userId: string, since: Date): Promise<number> {
    const row = await db
      .selectFrom('organization_creation_log')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('user_id', '=', userId)
      .where('created_at', '>=', since)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /**
   * Create a new organization
   */
  async createOrganization(input: CreateOrganizationInput): Promise<Organization> {
    // Generate slug from name
    const baseSlug = this.generateSlugFromName(input.name);

    // Find unique slug
    const uniqueSlug = await this.findUniqueSlug(baseSlug);

    // Org, owner membership and the creation log row commit together
    const org = await db.transaction().execute(async (trx) => {
      const created = await trx
        .insertInto('organizations')
        .values({
          name: input.name,
          slug: uniqueSlug,
          description: input.description || null,
          owner_id: input.userId,
          ...(config.DEFAULT_ORG_RETENTION_DAYS !== undefined
            ? { retention_days: config.DEFAULT_ORG_RETENTION_DAYS }
            : {}),
        })
        .returning(['id', 'name', 'slug', 'description', 'owner_id', 'retention_days', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();

      // Add user as owner member
      await trx
        .insertInto('organization_members')
        .values({
          organization_id: created.id,
          user_id: input.userId,
          role: 'owner',
        })
        .execute();

      // Append-only bookkeeping for MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH
      await trx
        .insertInto('organization_creation_log')
        .values({ user_id: input.userId, organization_id: created.id })
        .execute();

      return created;
    });

    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      description: org.description || undefined,
      ownerId: ownerOf(org),
      retentionDays: org.retention_days,
      createdAt: new Date(org.created_at),
      updatedAt: new Date(org.updated_at),
    };
  }

  /**
   * Get all organizations for a user (with their role)
   */
  async getUserOrganizations(userId: string): Promise<OrganizationWithRole[]> {
    const organizations = await db
      .selectFrom('organizations')
      .innerJoin('organization_members', 'organizations.id', 'organization_members.organization_id')
      .select([
        'organizations.id',
        'organizations.name',
        'organizations.slug',
        'organizations.description',
        'organizations.owner_id',
        'organizations.retention_days',
        'organizations.created_at',
        'organizations.updated_at',
        'organization_members.role',
      ])
      .where('organization_members.user_id', '=', userId)
      .orderBy('organizations.created_at', 'desc')
      .execute();

    return organizations.map((org) => ({
      id: org.id,
      name: org.name,
      slug: org.slug,
      description: org.description || undefined,
      ownerId: ownerOf(org),
      retentionDays: org.retention_days,
      createdAt: new Date(org.created_at),
      updatedAt: new Date(org.updated_at),
      role: org.role as OrgRole,
    }));
  }

  /**
   * Get an organization by ID
   */
  async getOrganizationById(
    organizationId: string,
    userId: string
  ): Promise<OrganizationWithRole | null> {
    const org = await db
      .selectFrom('organizations')
      .innerJoin('organization_members', 'organizations.id', 'organization_members.organization_id')
      .select([
        'organizations.id',
        'organizations.name',
        'organizations.slug',
        'organizations.description',
        'organizations.owner_id',
        'organizations.retention_days',
        'organizations.created_at',
        'organizations.updated_at',
        'organization_members.role',
      ])
      .where('organizations.id', '=', organizationId)
      .where('organization_members.user_id', '=', userId)
      .executeTakeFirst();

    if (!org) {
      return null;
    }

    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      description: org.description || undefined,
      ownerId: ownerOf(org),
      retentionDays: org.retention_days,
      createdAt: new Date(org.created_at),
      updatedAt: new Date(org.updated_at),
      role: org.role as OrgRole,
    };
  }

  /**
   * Get an organization by slug
   */
  async getOrganizationBySlug(
    slug: string,
    userId: string
  ): Promise<OrganizationWithRole | null> {
    const org = await db
      .selectFrom('organizations')
      .innerJoin('organization_members', 'organizations.id', 'organization_members.organization_id')
      .select([
        'organizations.id',
        'organizations.name',
        'organizations.slug',
        'organizations.description',
        'organizations.owner_id',
        'organizations.retention_days',
        'organizations.created_at',
        'organizations.updated_at',
        'organization_members.role',
      ])
      .where('organizations.slug', '=', slug)
      .where('organization_members.user_id', '=', userId)
      .executeTakeFirst();

    if (!org) {
      return null;
    }

    return {
      id: org.id,
      name: org.name,
      slug: org.slug,
      description: org.description || undefined,
      ownerId: ownerOf(org),
      retentionDays: org.retention_days,
      createdAt: new Date(org.created_at),
      updatedAt: new Date(org.updated_at),
      role: org.role as OrgRole,
    };
  }

  /**
   * Update an organization (owner only)
   */
  async updateOrganization(
    organizationId: string,
    userId: string,
    input: UpdateOrganizationInput
  ): Promise<Organization> {
    // Check if user is owner
    const org = await db
      .selectFrom('organizations')
      .select(['owner_id', 'slug'])
      .where('id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();

    if (!org) {
      throw new Error('Organization not found');
    }

    if (org.owner_id !== userId) {
      throw new Error('Only the organization owner can update it');
    }

    // Wrap slug generation + update in a transaction to prevent duplicate slugs under concurrent requests
    const updated = await db.transaction().execute(async (trx) => {
      let newSlug: string | undefined;

      if (input.slug !== undefined) {
        // Explicit slug from user: validate + global uniqueness check
        // Keeping the slug it has is always allowed (the internal organization's is reserved).
        const validationError = input.slug === org.slug ? null : validateSlug(input.slug);
        if (validationError) {
          throw new Error(validationError);
        }
        // An organization that already holds a reserved slug may keep it
        if (input.slug !== org.slug && isConfiguredReservedSlug(input.slug)) {
          throw new Error(`"${input.slug}" is a reserved slug`);
        }
        const conflict = await trx
          .selectFrom('organizations')
          .select('id')
          .where('slug', '=', input.slug)
          .where('id', '!=', organizationId)
          .executeTakeFirst();
        if (conflict) {
          throw new Error('An organization with this slug already exists');
        }
        newSlug = input.slug;
      } else if (input.name) {
        // Auto-regenerate from name (existing behavior, excluding self from conflict)
        const baseSlug = this.generateSlugFromName(input.name);
        let slug = baseSlug;
        let counter = 1;
        while (true) {
          const existing = await trx
            .selectFrom('organizations')
            .select('id')
            .where('slug', '=', slug)
            .where('id', '!=', organizationId)
            .executeTakeFirst();
          const reserved = slug !== org.slug && (isConfiguredReservedSlug(slug) || slug === INTERNAL_ORGANIZATION_SLUG);
          if (!existing && !reserved) break;
          slug = `${baseSlug}-${counter++}`;
        }
        newSlug = slug;
      }

      const row = await trx
        .updateTable('organizations')
        .set({
          ...(input.name && { name: input.name }),
          ...(newSlug && { slug: newSlug }),
          ...(input.description !== undefined && { description: input.description || null }),
          updated_at: new Date(),
        })
        .where('id', '=', organizationId)
        // Deleted meanwhile: never write a real slug back onto it.
        .where('deleted_at', 'is', null)
        .returning(['id', 'name', 'slug', 'description', 'owner_id', 'retention_days', 'created_at', 'updated_at'])
        .executeTakeFirst();
      if (!row) throw new Error('Organization not found');
      return row;
    });

    return {
      id: updated.id,
      name: updated.name,
      slug: updated.slug,
      description: updated.description || undefined,
      ownerId: ownerOf(updated),
      retentionDays: updated.retention_days,
      createdAt: new Date(updated.created_at),
      updatedAt: new Date(updated.updated_at),
    };
  }

  /**
   * Delete an organization (owner only)
   */
  async deleteOrganization(organizationId: string, userId: string): Promise<void> {
    // Check if user is owner
    const org = await db
      .selectFrom('organizations')
      .select('owner_id')
      .where('id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();

    if (!org) {
      throw new Error('Organization not found');
    }

    if (org.owner_id !== userId) {
      throw new Error('Only the organization owner can delete it');
    }

    await this.removeOrganization(organizationId);
  }

  /**
   * Delete an organization: it is gone for every API at once, and the purge
   * worker (organizations/purge.ts) removes its data on every storage engine,
   * then the row. A plain delete of the row cannot work: logs, spans and
   * metrics do not cascade from their project (migration 051), and on
   * ClickHouse and MongoDB nothing would remove them.
   *
   * Here, in one transaction: the row is marked deleted and its slug renamed
   * (the slug is unique, so it is free again at once), the projects are marked
   * deleted, members, invitations, API keys, access tokens, notifications and
   * pending webhook deliveries go, and alert rules, monitors, digests,
   * notification channels and receivers stop. Then the caches that would keep
   * its API keys and entitlements alive until their TTL are dropped.
   * No access check: callers authorize. Returns false when the organization
   * does not exist or is already deleted.
   */
  async removeOrganization(organizationId: string): Promise<boolean> {
    const removed = await db.transaction().execute((trx) => markOrganizationDeleted(trx, organizationId));
    if (!removed) return false;
    await dropOrganizationCaches(removed);
    return true;
  }

  /**
   * Get organization members
   */
  async getOrganizationMembers(
    organizationId: string,
    userId: string
  ): Promise<OrganizationMember[]> {
    // Check if user has access to this organization
    const hasAccess = await db
      .selectFrom('organization_members')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    if (!hasAccess) {
      throw new Error('You do not have access to this organization');
    }

    const members = await db
      .selectFrom('organization_members')
      .select(['id', 'organization_id', 'user_id', 'role', 'created_at'])
      .where('organization_id', '=', organizationId)
      .execute();

    return members.map((m) => ({
      id: m.id,
      organizationId: m.organization_id,
      userId: m.user_id,
      role: m.role as OrgRole,
      createdAt: new Date(m.created_at),
    }));
  }

  /**
   * Members of an organization as id, display name and role only (no email).
   * Trusted callers only: the caller has already established access.
   */
  async listMemberSummaries(
    organizationId: string
  ): Promise<{ id: string; name: string; role: OrgRole }[]> {
    const rows = await db
      .selectFrom('organization_members')
      .innerJoin('users', 'organization_members.user_id', 'users.id')
      .select(['users.id as id', 'users.name as name', 'organization_members.role as role'])
      .where('organization_members.organization_id', '=', organizationId)
      .orderBy('organization_members.created_at', 'asc')
      .execute();
    return rows.map((r) => ({ id: r.id, name: r.name, role: r.role as OrgRole }));
  }

  /**
   * Get organization members with user details
   */
  async getOrganizationMembersWithDetails(
    organizationId: string,
    userId: string
  ): Promise<OrganizationMemberWithUser[]> {
    // Check if user has access to this organization
    const hasAccess = await db
      .selectFrom('organization_members')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    if (!hasAccess) {
      throw new Error('You do not have access to this organization');
    }

    const members = await db
      .selectFrom('organization_members')
      .innerJoin('users', 'organization_members.user_id', 'users.id')
      .select([
        'organization_members.id',
        'organization_members.organization_id',
        'organization_members.user_id',
        'organization_members.role',
        'organization_members.created_at',
        'users.name',
        'users.email',
      ])
      .where('organization_members.organization_id', '=', organizationId)
      .orderBy('organization_members.created_at', 'asc')
      .execute();

    return members.map((m) => ({
      id: m.id,
      organizationId: m.organization_id,
      userId: m.user_id,
      role: m.role as OrgRole,
      createdAt: new Date(m.created_at),
      user: {
        id: m.user_id,
        name: m.name,
        email: m.email,
      },
    }));
  }

  /**
   * Role of a user in an organization, or null when not a member
   */
  async getMemberRole(organizationId: string, userId: string): Promise<OrgRole | null> {
    const member = await db
      .selectFrom('organization_members')
      .select(['role'])
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    return (member?.role as OrgRole | undefined) ?? null;
  }

  /**
   * Check if user is owner or admin
   */
  async isOwnerOrAdmin(organizationId: string, userId: string): Promise<boolean> {
    const member = await db
      .selectFrom('organization_members')
      .select(['role'])
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    return member?.role === 'owner' || member?.role === 'admin';
  }

  /**
   * Update member role (owner/admin only)
   */
  async updateMemberRole(
    organizationId: string,
    memberId: string,
    newRole: OrgRole,
    userId: string
  ): Promise<void> {
    // Check if user has permission
    const currentUserMember = await db
      .selectFrom('organization_members')
      .select(['role'])
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    if (!currentUserMember || (currentUserMember.role !== 'owner' && currentUserMember.role !== 'admin')) {
      throw new Error('Only owners and admins can change member roles');
    }

    // Get target member
    const targetMember = await db
      .selectFrom('organization_members')
      .select(['user_id', 'role'])
      .where('id', '=', memberId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    if (!targetMember) {
      throw new Error('Member not found');
    }

    // Prevent changing owner role (unless you're the owner)
    if (targetMember.role === 'owner' && currentUserMember.role !== 'owner') {
      throw new Error('Only the owner can change the owner role');
    }

    // Prevent changing to owner (unless you're the owner)
    if (newRole === 'owner' && currentUserMember.role !== 'owner') {
      throw new Error('Only the owner can promote someone to owner');
    }

    // Don't allow self-demotion from owner
    if (targetMember.user_id === userId && currentUserMember.role === 'owner' && newRole !== 'owner') {
      throw new Error('Cannot demote yourself from owner. Transfer ownership first.');
    }

    // Admins may only manage plain members and may not grant the admin role
    // (creating peer admins is owner-only), consistent with removeMember.
    if (currentUserMember.role === 'admin' && (targetMember.role !== 'member' || newRole !== 'member')) {
      throw new Error('Admins can only manage member-level roles');
    }

    await this.applyMemberRole(
      organizationId,
      memberId,
      targetMember.user_id,
      newRole,
      targetMember.user_id !== userId
    );
  }

  /**
   * Write a role change and notify the member. No permission checks: callers
   * (updateMemberRole, extensions) decide who may do this. With `guardOwner`
   * the write is skipped when the member is an owner; returns whether a row changed.
   */
  async applyMemberRole(
    organizationId: string,
    memberId: string,
    targetUserId: string,
    newRole: OrgRole,
    notify = true,
    guardOwner = false
  ): Promise<boolean> {
    let update = db.updateTable('organization_members').set({ role: newRole }).where('id', '=', memberId);
    if (guardOwner) update = update.where('role', '!=', 'owner');
    const res = await update.executeTakeFirst();
    if (guardOwner && Number(res.numUpdatedRows) === 0) return false;

    if (!notify) return true;
    // Create notification for the affected user
    const org = await db
      .selectFrom('organizations')
      .select(['name'])
      .where('id', '=', organizationId)
      .executeTakeFirst();

    if (org) {
      await notificationsService.createNotification({
        userId: targetUserId,
        type: 'system',
        title: `Role changed in ${org.name}`,
        message: `Your role has been changed to ${newRole}`,
        organizationId,
      });
    }
    return true;
  }

  /**
   * Remove member from organization (owner/admin only)
   */
  async removeMember(
    organizationId: string,
    memberId: string,
    userId: string
  ): Promise<void> {
    // Check if user has permission
    const currentUserMember = await db
      .selectFrom('organization_members')
      .select(['role', 'user_id'])
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    if (!currentUserMember) {
      throw new Error('You are not a member of this organization');
    }

    if (currentUserMember.role !== 'owner' && currentUserMember.role !== 'admin') {
      throw new Error('Only owners and admins can remove members');
    }

    // Get target member
    const targetMember = await db
      .selectFrom('organization_members')
      .select(['role', 'user_id'])
      .where('id', '=', memberId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    if (!targetMember) {
      throw new Error('Member not found');
    }

    // Cannot remove yourself
    if (targetMember.user_id === userId) {
      throw new Error('Cannot remove yourself. Use leave organization instead.');
    }

    // Cannot remove owner
    if (targetMember.role === 'owner') {
      throw new Error('Cannot remove the organization owner');
    }

    // Admin cannot remove other admin or owner
    if (currentUserMember.role === 'admin' && targetMember.role !== 'member') {
      throw new Error('Admins can only remove members');
    }

    await this.deleteMember(organizationId, memberId, targetMember.user_id);
  }

  /**
   * Delete a membership row and notify the user. No permission checks: callers
   * (removeMember, extensions) decide who may do this. With `guardOwner` an
   * owner row is never deleted; returns whether a row was deleted.
   */
  async deleteMember(
    organizationId: string,
    memberId: string,
    targetUserId: string,
    guardOwner = false
  ): Promise<boolean> {
    let del = db
      .deleteFrom('organization_members')
      .where('id', '=', memberId)
      .where('organization_id', '=', organizationId);
    if (guardOwner) del = del.where('role', '!=', 'owner');
    const res = await del.executeTakeFirst();
    if (guardOwner && Number(res.numDeletedRows) === 0) return false;
    membershipRemoved(targetUserId);

    // Notify the removed user
    const org = await db
      .selectFrom('organizations')
      .select(['name'])
      .where('id', '=', organizationId)
      .executeTakeFirst();

    if (org) {
      await notificationsService.createNotification({
        userId: targetUserId,
        type: 'system',
        title: `Removed from ${org.name}`,
        message: `You have been removed from ${org.name}`,
        organizationId,
        // Stays visible after the membership is gone.
        metadata: { kind: 'membership_removed' },
      });
    }
    return true;
  }

  /**
   * Leave organization (member self-removal)
   */
  async leaveOrganization(organizationId: string, userId: string): Promise<void> {
    const member = await db
      .selectFrom('organization_members')
      .select(['id', 'role'])
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    if (!member) {
      throw new Error('You are not a member of this organization');
    }

    if (member.role === 'owner') {
      throw new Error('Cannot leave as owner. Transfer ownership or delete the organization.');
    }

    // The role check is repeated in the DELETE: a transfer that promotes this
    // member while we wait on the row lock makes the WHERE fail on recheck,
    // instead of deleting the new owner and leaving the org ownerless.
    const deleted = await db
      .deleteFrom('organization_members')
      .where('id', '=', member.id)
      .where('role', '!=', 'owner')
      .executeTakeFirst();

    if (Number(deleted.numDeletedRows) !== 1) {
      const still = await db
        .selectFrom('organization_members')
        .select('role')
        .where('id', '=', member.id)
        .executeTakeFirst();
      if (still?.role === 'owner') {
        throw new Error('Cannot leave as owner. Transfer ownership or delete the organization.');
      }
      throw new Error('You are not a member of this organization');
    }
    membershipRemoved(userId);
  }

  /**
   * Transfer ownership to another member. The previous owner becomes an admin.
   * The organization row is locked so concurrent transfers serialize and
   * exactly one owner remains. When MAX_ORGANIZATIONS_PER_USER is set the
   * receiver must have a free ownership slot (same per-user lock as creation).
   * The audit row is written inside the transaction; the notification is best effort.
   */
  async transferOwnership(
    organizationId: string,
    currentOwnerId: string,
    newOwnerUserId: string
  ): Promise<{ previousOwnerId: string; newOwnerId: string }> {
    const run = async () =>
      db.transaction().execute(async (trx) => {
        const org = await trx
          .selectFrom('organizations')
          .select(['id', 'name', 'owner_id'])
          .where('id', '=', organizationId)
          .where('deleted_at', 'is', null)
          .forUpdate()
          .executeTakeFirst();

        if (!org) {
          throw new Error('Organization not found');
        }

        if (org.owner_id !== currentOwnerId) {
          throw new Error('Only the organization owner can transfer ownership');
        }

        if (newOwnerUserId === currentOwnerId) {
          throw new Error('You already own this organization');
        }

        const target = await trx
          .selectFrom('organization_members')
          .innerJoin('users', 'users.id', 'organization_members.user_id')
          .select(['organization_members.id'])
          .where('organization_members.organization_id', '=', organizationId)
          .where('organization_members.user_id', '=', newOwnerUserId)
          .where('users.disabled', '=', false)
          .forUpdate('organization_members')
          .executeTakeFirst();

        if (!target) {
          throw new Error('The new owner must be a member of this organization');
        }

        const { maxOwned } = await this.getUserOrganizationCaps(newOwnerUserId);
        if (maxOwned !== null) {
          const owned = await this.countOwnedOrganizations(newOwnerUserId);
          if (owned >= maxOwned) {
            throw new OrganizationLimitError(maxOwned);
          }
        }

        await trx
          .updateTable('organizations')
          .set({ owner_id: newOwnerUserId })
          .where('id', '=', organizationId)
          .execute();

        const promoted = await trx
          .updateTable('organization_members')
          .set({ role: 'owner' })
          .where('organization_id', '=', organizationId)
          .where('user_id', '=', newOwnerUserId)
          .executeTakeFirst();
        if (Number(promoted.numUpdatedRows) !== 1) {
          throw new Error('The new owner must be a member of this organization');
        }

        await trx
          .updateTable('organization_members')
          .set({ role: 'admin' })
          .where('organization_id', '=', organizationId)
          .where('user_id', '=', currentOwnerId)
          .execute();

        await auditLogService.record(
          {
            action: 'org.ownership_transferred',
            target: { type: 'organization', id: organizationId },
            organizationId,
            metadata: { previousOwnerId: currentOwnerId, newOwnerId: newOwnerUserId },
          },
          { trx }
        );

        return org.name;
      });

    // The receiver's limit can come from the instance setting or from a
    // per-user override, so the lock is taken whenever one is in force.
    const receiverCaps = await this.getUserOrganizationCaps(newOwnerUserId);
    const orgName =
      receiverCaps.maxOwned !== null
        ? await withLimitLock(`user:${newOwnerUserId}`, 'organizations.create', run)
        : await run();

    try {
      const title = `You are now the owner of ${orgName}`;
      await notificationsService.createNotification({
        userId: newOwnerUserId,
        type: 'system',
        title: title.length > 255 ? `${title.slice(0, 254)}…` : title,
        message: `Ownership of ${orgName} was transferred to you`,
        organizationId,
      });
    } catch (err) {
      console.error('[Organizations] ownership transfer notification failed:', err);
    }

    return { previousOwnerId: currentOwnerId, newOwnerId: newOwnerUserId };
  }
}

/** What a deleted organization leaves in the caches (see dropOrganizationCaches). */
export interface DeletedOrganization {
  organizationId: string;
  keyHashes: string[];
  projectIds: string[];
}

/**
 * The transactional part of an organization delete (see removeOrganization),
 * shared with the account delete, which removes the organizations a user
 * owns in the same transaction as the user. Returns null when the
 * organization does not exist or is already deleted.
 */
export async function markOrganizationDeleted(
  trx: Transaction<Database>,
  organizationId: string
): Promise<DeletedOrganization | null> {
  const org = await trx
    .updateTable('organizations')
    .set({
      deleted_at: sql`now()`,
      // Outside the slug syntax (validateSlug), so no organization can hold
      // it already or take it later.
      slug: sql`'deleted:' || id::text`,
      updated_at: new Date(),
    })
    .where('id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .returning('id')
    .executeTakeFirst();
  if (!org) return null;

  const projectIds = (
    await trx.selectFrom('projects').select('id').where('organization_id', '=', organizationId).execute()
  ).map((p) => p.id);

  const keys =
    projectIds.length > 0
      ? await trx.deleteFrom('api_keys').where('project_id', 'in', projectIds).returning('key_hash').execute()
      : [];
  await trx
    .updateTable('projects')
    .set({ deleted_at: sql`now()` })
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .execute();
  if (projectIds.length > 0) {
    await trx.updateTable('receivers').set({ enabled: false }).where('project_id', 'in', projectIds).execute();
  }

  await trx.deleteFrom('organization_members').where('organization_id', '=', organizationId).execute();
  await trx.deleteFrom('organization_invitations').where('organization_id', '=', organizationId).execute();
  await trx.deleteFrom('access_tokens').where('organization_id', '=', organizationId).execute();
  await trx.deleteFrom('notifications').where('organization_id', '=', organizationId).execute();
  await trx.deleteFrom('webhook_deliveries').where('organization_id', '=', organizationId).execute();

  // Nothing may run or notify for it until the purge: the workers that
  // evaluate these read them without going through a member.
  // Whatever brings an organization back finds rules that start from then (alerts/minute-windows.ts).
  await trx.updateTable('alert_rules').set({ enabled: false, last_evaluated_at: null }).where('organization_id', '=', organizationId).execute();
  await trx.updateTable('monitors').set({ enabled: false }).where('organization_id', '=', organizationId).execute();
  await trx.updateTable('digest_configs').set({ enabled: false }).where('organization_id', '=', organizationId).execute();
  await trx
    .updateTable('notification_channels')
    .set({ enabled: false })
    .where('organization_id', '=', organizationId)
    .execute();

  return { organizationId, keyHashes: keys.map((k) => k.key_hash), projectIds };
}

/** After the commit: the caches that would keep API keys and entitlements alive until their TTL. */
export async function dropOrganizationCaches(removed: DeletedOrganization): Promise<void> {
  await Promise.all([
    ...removed.keyHashes.map((hash) => CacheManager.invalidateApiKey(hash)),
    ...removed.projectIds.map((id) => CacheManager.invalidateProjectCache(id)),
    CacheManager.invalidateOrgCache(removed.organizationId),
  ]);
  capabilities.invalidate(removed.organizationId);
}
