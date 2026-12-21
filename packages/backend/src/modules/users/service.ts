import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { db } from '../../database/connection.js';
import type { Database } from '../../database/types.js';
import { auditLogService } from '../audit-log/service.js';
import {
  dropOrganizationCaches,
  markOrganizationDeleted,
  type DeletedOrganization,
} from '../organizations/service.js';
import { CacheManager, CACHE_TTL } from '../../utils/cache.js';
import { INTERNAL_ORGANIZATION_SLUG } from '../../utils/slug.js';
import { isEmailVerificationRequired } from './email-verification-flag.js';
import { assertStrongPassword } from '../../lib/password-policy.js';

const SALT_ROUNDS = 10;

// Constant key for the Postgres transaction-scoped advisory lock that
// serializes the first-admin promotion decision across concurrent
// registrations (see createUser).
const FIRST_ADMIN_ADVISORY_LOCK = 947163001;

export interface CreateUserInput {
  email: string;
  password: string;
  name: string;
  /** Terms version accepted at registration (terms seam active only). */
  termsVersion?: string;
}

export interface SessionInfo {
  sessionId: string;
  userId: string;
  token: string;
  expiresAt: Date;
}

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  is_admin: boolean;
  disabled: boolean;
  createdAt: Date;
  lastLogin: Date | null;
}

export interface UpdateUserInput {
  name?: string;
  email?: string;
  currentPassword?: string;
  newPassword?: string;
}

/** An organization the user owns, as the account page lists it. */
export interface OwnedOrganization {
  id: string;
  name: string;
  slug: string;
  /** Members including the owner. */
  memberCount: number;
  /** Members other than this user: any blocks the account delete. */
  otherMemberCount: number;
}

/**
 * What confirms an account delete: the password for an account that has one;
 * an account without one (SSO only) types its email address instead, from a
 * session signed in within RECENT_SIGN_IN_MS (sessionToken).
 */
export interface DeleteUserConfirmation {
  password?: string;
  confirmEmail?: string;
  /** The session the request comes from: an SSO-only account needs a recent one. */
  sessionToken?: string;
}

/** How fresh the session of an SSO-only account must be to delete it. */
export const RECENT_SIGN_IN_MS = 15 * 60 * 1000;

/**
 * An SSO-only account has no password to confirm with: deleting it needs a
 * session created in the last RECENT_SIGN_IN_MS, so a stolen or forgotten
 * session alone cannot do it.
 */
export class RecentSignInRequiredError extends Error {
  constructor() {
    super('Sign in again to delete your account');
    this.name = 'RecentSignInRequiredError';
  }
}

/**
 * The account still owns organizations other people work in: it cannot be
 * deleted until each has another owner.
 */
export class OwnedOrganizationsHaveMembersError extends Error {
  constructor(public readonly organizations: OwnedOrganization[]) {
    super(
      `Transfer ownership of ${organizations.map((o) => o.name).join(', ')} before deleting your account: ` +
        'other members still use them.'
    );
    this.name = 'OwnedOrganizationsHaveMembersError';
  }
}

export class UsersService {
  /**
   * Hash a password using bcrypt
   */
  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, SALT_ROUNDS);
  }

  /**
   * Verify a password against a hash
   */
  async verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  /**
   * Generate a secure random session token
   */
  generateToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  /**
   * Check if any admin user currently exists in the database.
   * Used to decide whether a newly registered user should be promoted to admin.
   */
  async hasAnyAdmin(): Promise<boolean> {
    const result = await db
      .selectFrom('users')
      .select(db.fn.count('id').as('count'))
      .where('is_admin', '=', true)
      .executeTakeFirst();

    return Number(result?.count || 0) > 0;
  }

  /**
   * Create a new user.
   * If no admin exists yet, the new user is automatically promoted to admin
   * so the instance always has at least one user able to access admin settings.
   */
  async createUser(input: CreateUserInput): Promise<UserProfile> {
    // Normalize email so registration/login are case-insensitive and consistent
    // with the OIDC/invitation paths, preventing duplicate accounts.
    const email = input.email.toLowerCase().trim();

    // Check if user already exists
    const existingUser = await db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirst();

    if (existingUser) {
      throw new Error('User with this email already exists');
    }

    // Hash the password (outside the lock below - bcrypt is intentionally slow)
    const passwordHash = await this.hashPassword(input.password);

    // Decide first-admin promotion and insert atomically. Without serialization,
    // two concurrent registrations in the zero-admin bootstrap window could each
    // observe "no admin yet" and both be promoted. A transaction-scoped advisory
    // lock makes the check-then-insert atomic, so at most one registration wins
    // the promotion. The lock is released automatically on commit/rollback.
    const user = await db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(${FIRST_ADMIN_ADVISORY_LOCK})`.execute(trx);

      const adminRow = await trx
        .selectFrom('users')
        .select('id')
        .where('is_admin', '=', true)
        .executeTakeFirst();

      const shouldBeAdmin = !adminRow;
      if (shouldBeAdmin) {
        console.log(`[Users] No admin exists yet. Promoting ${email} to admin on registration.`);
      }

      return trx
        .insertInto('users')
        .values({
          email,
          password_hash: passwordHash,
          name: input.name,
          is_admin: shouldBeAdmin,
          // Column default (NOW()) marks the user verified; only an enabled gate
          // starts a local registration as unverified.
          ...(isEmailVerificationRequired() ? { email_verified_at: null } : {}),
          // Terms seam: acceptance is recorded in the same insert.
          ...(input.termsVersion ? { terms_accepted_at: sql`NOW()`, terms_version: input.termsVersion } : {}),
        })
        .returning(['id', 'email', 'name', 'is_admin', 'disabled', 'created_at', 'last_login'])
        .executeTakeFirstOrThrow();
    });

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      is_admin: user.is_admin,
      disabled: user.disabled,
      createdAt: new Date(user.created_at),
      lastLogin: user.last_login ? new Date(user.last_login) : null,
    };
  }

  /**
   * Validate a session token and return user info
   * Cached for performance - session validation happens on every request
   */
  async validateSession(token: string): Promise<UserProfile | null> {
    // Try cache first
    const cacheKey = CacheManager.sessionKey(token);
    const cached = await CacheManager.get<UserProfile & { expiresAt: string }>(cacheKey);

    if (cached) {
      // Check if cached session is expired
      if (new Date(cached.expiresAt) < new Date()) {
        await CacheManager.invalidateSession(token);
        await db.deleteFrom('sessions').where('token', '=', token).execute();
        return null;
      }
      // Check if user was disabled after session was cached
      if (cached.disabled) {
        await CacheManager.invalidateSession(token);
        return null;
      }
      // Convert date strings back to Date objects
      return {
        ...cached,
        createdAt: new Date(cached.createdAt),
        lastLogin: cached.lastLogin ? new Date(cached.lastLogin) : null,
      };
    }

    // Cache miss - query database
    const session = await db
      .selectFrom('sessions')
      .innerJoin('users', 'users.id', 'sessions.user_id')
      .select([
        'users.id',
        'users.email',
        'users.name',
        'users.is_admin',
        'users.disabled',
        'users.created_at',
        'users.last_login',
        'sessions.expires_at',
      ])
      .where('sessions.token', '=', token)
      .executeTakeFirst();

    if (!session) {
      return null;
    }

    // Check if session is expired
    const now = new Date();
    if (new Date(session.expires_at) < now) {
      // Delete expired session
      await db
        .deleteFrom('sessions')
        .where('token', '=', token)
        .execute();
      return null;
    }

    // Check if user is disabled
    if (session.disabled) {
      return null;
    }

    const userProfile: UserProfile = {
      id: session.id,
      email: session.email,
      name: session.name,
      is_admin: session.is_admin,
      disabled: session.disabled,
      createdAt: new Date(session.created_at),
      lastLogin: session.last_login ? new Date(session.last_login) : null,
    };

    // Cache the session with expiry info
    // Calculate TTL based on session expiry (max 30 minutes)
    const expiresAt = new Date(session.expires_at);
    const ttlMs = expiresAt.getTime() - now.getTime();
    const ttlSeconds = Math.min(Math.floor(ttlMs / 1000), CACHE_TTL.SESSION);

    if (ttlSeconds > 0) {
      await CacheManager.set(
        cacheKey,
        { ...userProfile, expiresAt: session.expires_at },
        ttlSeconds
      );
    }

    return userProfile;
  }

  /**
   * Logout (delete session)
   */
  async logout(token: string): Promise<void> {
    // Invalidate cache first
    await CacheManager.invalidateSession(token);

    await db
      .deleteFrom('sessions')
      .where('token', '=', token)
      .execute();
  }

  /**
   * Revoke every session of a user (rows first, then the cache entries).
   * Returns the number of sessions removed.
   */
  async revokeAllSessions(userId: string): Promise<number> {
    // Rows first: a request racing the revoke can no longer find a row to
    // re-cache once its cache entry is dropped.
    const sessions = await db
      .deleteFrom('sessions')
      .where('user_id', '=', userId)
      .returning('token')
      .execute();

    for (const s of sessions) {
      await CacheManager.invalidateSession(s.token);
    }

    return sessions.length;
  }

  /**
   * Revoke every session of a user except the one making the request (after a
   * password change, other browsers must sign in again). Returns the number
   * of sessions removed.
   */
  async revokeOtherSessions(userId: string, keepToken: string): Promise<number> {
    const sessions = await db
      .deleteFrom('sessions')
      .where('user_id', '=', userId)
      .where('token', '!=', keepToken)
      .returning('token')
      .execute();

    for (const s of sessions) {
      await CacheManager.invalidateSession(s.token);
    }

    return sessions.length;
  }

  /**
   * Whether the account has a local password (false: it signs in with SSO only).
   */
  async hasPassword(userId: string): Promise<boolean> {
    const row = await db.selectFrom('users').select('password_hash').where('id', '=', userId).executeTakeFirst();
    return Boolean(row?.password_hash);
  }

  /**
   * The organizations the user owns that an account delete would take along,
   * with their member counts. The self-monitoring organization is left out:
   * it passes to another administrator instead.
   */
  async getOwnedOrganizations(userId: string, executor: Kysely<Database> = db): Promise<OwnedOrganization[]> {
    const rows = await executor
      .selectFrom('organizations')
      .select((eb) => [
        'organizations.id',
        'organizations.name',
        'organizations.slug',
        eb
          .selectFrom('organization_members')
          .select(eb.fn.countAll<string>().as('n'))
          .whereRef('organization_members.organization_id', '=', 'organizations.id')
          .as('member_count'),
        eb
          .selectFrom('organization_members')
          .select(eb.fn.countAll<string>().as('n'))
          .whereRef('organization_members.organization_id', '=', 'organizations.id')
          .where('organization_members.user_id', '!=', userId)
          .as('other_member_count'),
      ])
      .where('organizations.owner_id', '=', userId)
      .where('organizations.deleted_at', 'is', null)
      .orderBy('organizations.name')
      .execute();

    const owned: OwnedOrganization[] = [];
    for (const row of rows) {
      if (await isInternalOrganization(executor, row.id, row.slug, userId)) continue;
      owned.push({
        id: row.id,
        name: row.name,
        slug: row.slug,
        memberCount: Number(row.member_count ?? 0),
        otherMemberCount: Number(row.other_member_count ?? 0),
      });
    }
    return owned;
  }

  /**
   * Get user by ID
   */
  async getUserById(userId: string): Promise<UserProfile | null> {
    const user = await db
      .selectFrom('users')
      .select(['id', 'email', 'name', 'is_admin', 'disabled', 'created_at', 'last_login'])
      .where('id', '=', userId)
      .executeTakeFirst();

    if (!user) {
      return null;
    }

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      is_admin: user.is_admin,
      disabled: user.disabled,
      createdAt: new Date(user.created_at),
      lastLogin: user.last_login ? new Date(user.last_login) : null,
    };
  }

  /**
   * Update user profile
   */
  async updateUser(userId: string, input: UpdateUserInput): Promise<UserProfile> {
    const user = await this.getUserById(userId);
    if (!user) {
      throw new Error('User not found');
    }

    // Normalize a new email the same way as registration/login.
    const normalizedEmail = input.email ? input.email.toLowerCase().trim() : undefined;

    // If changing email, check if new email already exists
    if (normalizedEmail && normalizedEmail !== user.email) {
      const existingUser = await db
        .selectFrom('users')
        .select('id')
        .where('email', '=', normalizedEmail)
        .executeTakeFirst();

      if (existingUser) {
        throw new Error('Email already in use');
      }
    }

    const emailChanging = Boolean(normalizedEmail && normalizedEmail !== user.email);

    // A new password or a new email address needs the current password: with
    // a stolen session alone, a new address plus "forgot password" would take
    // the account over.
    if (input.newPassword || emailChanging) {
      const userWithPassword = await db
        .selectFrom('users')
        .select('password_hash')
        .where('id', '=', userId)
        .executeTakeFirst();

      if (!userWithPassword) {
        throw new Error('User not found');
      }

      // SSO-only accounts have nothing to re-authenticate with here: their
      // email cannot be changed from the profile (it belongs to the identity
      // provider), and there is no password to change.
      if (!userWithPassword.password_hash) {
        throw new Error(
          input.newPassword
            ? 'Password cannot be changed for external auth users'
            : 'Your account signs in with single sign-on, so its email cannot be changed here'
        );
      }

      if (!input.currentPassword) {
        throw new Error(
          input.newPassword
            ? 'Current password is required to set a new password'
            : 'Current password is required to change the email'
        );
      }

      const isValidPassword = await this.verifyPassword(
        input.currentPassword,
        userWithPassword.password_hash
      );

      if (!isValidPassword) {
        throw new Error('Current password is incorrect');
      }

      // Judged only once the caller proved they own the account.
      if (input.newPassword) {
        assertStrongPassword(input.newPassword, {
          email: normalizedEmail ?? user.email,
          name: input.name ?? user.name,
        });
      }
    }

    // Build update object
    const updateData: any = {};
    if (input.name) updateData.name = input.name;
    if (normalizedEmail) updateData.email = normalizedEmail;
    // Gate on: a new address starts unverified, written atomically with the email.
    if (normalizedEmail && normalizedEmail !== user.email && isEmailVerificationRequired()) {
      updateData.email_verified_at = null;
    }
    if (input.newPassword) {
      updateData.password_hash = await this.hashPassword(input.newPassword);
    }

    // Update user. A changed email or password kills outstanding reset links in
    // the same transaction (a link mailed to the old address must not verify
    // the new one or reset a credential the user just chose).
    const invalidateResetTokens =
      Boolean(input.newPassword) || Boolean(normalizedEmail && normalizedEmail !== user.email);
    const updatedUser = await db.transaction().execute(async (trx) => {
      if (invalidateResetTokens) {
        await trx
          .updateTable('password_reset_tokens')
          .set({ used_at: sql`NOW()` })
          .where('user_id', '=', userId)
          .where('used_at', 'is', null)
          .execute();
      }
      return trx
        .updateTable('users')
        .set(updateData)
        .where('id', '=', userId)
        .returning(['id', 'email', 'name', 'is_admin', 'disabled', 'created_at', 'last_login'])
        .executeTakeFirstOrThrow();
    });

    return {
      id: updatedUser.id,
      email: updatedUser.email,
      name: updatedUser.name,
      is_admin: updatedUser.is_admin,
      disabled: updatedUser.disabled,
      createdAt: new Date(updatedUser.created_at),
      lastLogin: updatedUser.last_login ? new Date(updatedUser.last_login) : null,
    };
  }

  /**
   * Delete user account. An account with a password confirms with it; an
   * SSO-only account (no password) confirms by typing its email address,
   * from a session signed in within the last 15 minutes
   * (RecentSignInRequiredError). Refused while the user owns an organization other people are members of
   * (OwnedOrganizationsHaveMembersError): ownership goes to one of them first.
   */
  async deleteUser(userId: string, confirmation: string | DeleteUserConfirmation): Promise<void> {
    const confirm: DeleteUserConfirmation =
      typeof confirmation === 'string' ? { password: confirmation } : confirmation;
    const user = await db
      .selectFrom('users')
      .select(['password_hash', 'email'])
      .where('id', '=', userId)
      .executeTakeFirst();

    if (!user) {
      throw new Error('User not found');
    }

    if (user.password_hash) {
      if (!confirm.password || !(await this.verifyPassword(confirm.password, user.password_hash))) {
        throw new Error('Invalid password');
      }
    } else {
      if ((confirm.confirmEmail ?? '').trim().toLowerCase() !== user.email.toLowerCase()) {
        throw new Error('Type your email address to confirm');
      }
      const session = confirm.sessionToken
        ? await db
            .selectFrom('sessions')
            .select('created_at')
            .where('token', '=', confirm.sessionToken)
            .where('user_id', '=', userId)
            .executeTakeFirst()
        : undefined;
      if (!session || Date.now() - new Date(session.created_at).getTime() > RECENT_SIGN_IN_MS) {
        throw new RecentSignInRequiredError();
      }
    }

    // The organizations the user owns without other members go with the
    // account: marked deleted in the same transaction and purged by the
    // worker, like an organization delete. Deleting the user row cannot take
    // them along: their projects' logs, spans and metrics do not cascade
    // (migration 051), and on ClickHouse and MongoDB nothing would remove
    // them. One with other members blocks the delete (checked under the row
    // locks, so a transfer racing the delete is seen). Memberships elsewhere,
    // personal access tokens, identities and pending tokens go with the row
    // (cascade); projects created in organizations of others stay (creator
    // set to null, migration 099).
    // The self-monitoring organization is the instance's, not the user's: it
    // passes to another administrator instead (none: it stays without owner),
    // so internal logging goes on.
    const run = () =>
      db.transaction().execute(async (trx) => {
        const owned = await trx
          .selectFrom('organizations')
          .select(['id', 'slug'])
          .where('owner_id', '=', userId)
          .where('deleted_at', 'is', null)
          .orderBy('id')
          .forUpdate()
          .execute();
        const shared = (await this.getOwnedOrganizations(userId, trx)).filter((o) => o.otherMemberCount > 0);
        if (shared.length > 0) {
          throw new OwnedOrganizationsHaveMembersError(shared);
        }
        const orgs: DeletedOrganization[] = [];
        for (const { id, slug } of owned) {
          if (await isInternalOrganization(trx, id, slug, userId)) {
            await handOverInternalOrganization(trx, id, userId);
            continue;
          }
          const removed = await markOrganizationDeleted(trx, id);
          if (removed) orgs.push(removed);
        }
        const sessions = await trx.deleteFrom('sessions').where('user_id', '=', userId).returning('token').execute();
        await trx.deleteFrom('users').where('id', '=', userId).execute();
        return { orgs, sessions };
      });

    // A writer adding rows to two of the user's organizations takes their
    // locks in its own order and can deadlock with the delete: PostgreSQL then
    // cancels one of them. Once more, then the error.
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run();
    } catch (err) {
      if ((err as { code?: string }).code !== '40P01') throw err;
      result = await run();
    }
    const { orgs, sessions } = result;

    // Cached sessions would stay valid until their TTL.
    for (const s of sessions) await CacheManager.invalidateSession(s.token);
    for (const org of orgs) {
      await dropOrganizationCaches(org);
      await auditLogService.record({
        action: 'org.deleted',
        target: { type: 'organization', id: org.organizationId },
        organizationId: org.organizationId,
        metadata: { via: 'account_delete' },
      });
    }
  }

  /**
   * Delete all expired sessions (cleanup job)
   */
  async cleanupExpiredSessions(): Promise<number> {
    const result = await db
      .deleteFrom('sessions')
      .where('expires_at', '<', new Date())
      .executeTakeFirst();

    return Number(result.numDeletedRows || 0);
  }
}

export const usersService = new UsersService();

/**
 * Whether an organization is the self-monitoring one, as the setup in
 * utils/internal-logging-bootstrap.ts makes it: its slug (reserved for users
 * since 1.9, but an older instance may hold a user's organization with it),
 * an administrator as owner, and its "Internal Monitoring" project.
 */
async function isInternalOrganization(trx: Kysely<Database>, organizationId: string, slug: string, ownerId: string): Promise<boolean> {
  if (slug !== INTERNAL_ORGANIZATION_SLUG) return false;
  const owner = await trx.selectFrom('users').select('is_admin').where('id', '=', ownerId).executeTakeFirst();
  if (!owner?.is_admin) return false;
  const project = await trx
    .selectFrom('projects')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('name', '=', 'Internal Monitoring')
    .executeTakeFirst();
  return project !== undefined;
}

/**
 * Gives the self-monitoring organization to the first other administrator
 * (owner and member), so an account delete does not stop internal logging.
 * Without one it keeps no owner and no member, and goes on logging.
 */
async function handOverInternalOrganization(trx: Transaction<Database>, organizationId: string, leavingUserId: string): Promise<void> {
  const admin = await trx
    .selectFrom('users')
    .select('id')
    .where('is_admin', '=', true)
    .where('disabled', '=', false)
    .where('id', '!=', leavingUserId)
    .orderBy('created_at', 'asc')
    .executeTakeFirst();
  if (!admin) return;
  await trx.updateTable('organizations').set({ owner_id: admin.id, updated_at: new Date() }).where('id', '=', organizationId).execute();
  await trx
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: admin.id, role: 'owner' })
    .onConflict((oc) => oc.columns(['organization_id', 'user_id']).doUpdateSet({ role: 'owner' }))
    .execute();
}
