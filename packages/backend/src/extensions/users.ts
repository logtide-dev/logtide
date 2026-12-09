import { db } from '../database/index.js';
import { CacheManager } from '../utils/cache.js';
import { auditLogService } from '../modules/audit-log/service.js';
import { authenticationService } from '../modules/auth/authentication-service.js';
import { usersService } from '../modules/users/service.js';
import { emitLoginSucceeded } from './login-listeners.js';
import { UUID_RE } from './auth.js';
import { EmailExistsError, UserNotAllowedError } from './types.js';
import type { ExtensionSessions, ExtensionUser, ExtensionUsers } from './types.js';

const GET_MANY_MAX = 500;
const TTL_MIN_SECONDS = 60;
const TTL_MAX_SECONDS = 2592000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const PG_UNIQUE_VIOLATION = '23505';

const USER_COLUMNS = [
  'id',
  'email',
  'name',
  'disabled',
  'is_admin',
  'password_hash',
  'email_verified_at',
] as const;

interface UserRow {
  id: string;
  email: string;
  name: string;
  disabled: boolean;
  is_admin: boolean;
  password_hash: string | null;
  email_verified_at: Date | string | null;
}

function toExtensionUser(r: UserRow): ExtensionUser {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    disabled: r.disabled,
    hasPassword: r.password_hash !== null,
    emailVerified: r.email_verified_at !== null,
    isInstanceAdmin: r.is_admin,
  };
}

const NAME_MAX = 255;

export function createExtensionUsers(name: string): ExtensionUsers {
  const actor = { type: 'system' as const, id: null, label: `ext:${name}` };

  return {
    async getByEmail(email) {
      if (typeof email !== 'string') return null;
      // Same normalization as usersService.createUser.
      const normalized = email.toLowerCase().trim();
      if (!EMAIL_RE.test(normalized)) return null;
      const row = await db
        .selectFrom('users')
        .select(USER_COLUMNS)
        .where('email', '=', normalized)
        .executeTakeFirst();
      return row ? toExtensionUser(row) : null;
    },

    async getMany(userIds) {
      const ids = [...new Set(userIds)];
      if (ids.length > GET_MANY_MAX) {
        throw new RangeError(`[Extensions] users.getMany accepts at most ${GET_MANY_MAX} ids`);
      }
      const valid = ids.filter((id) => typeof id === 'string' && UUID_RE.test(id));
      if (valid.length === 0) return [];
      const rows = await db
        .selectFrom('users')
        .select(USER_COLUMNS)
        .where('id', 'in', valid)
        .execute();
      const byId = new Map(rows.map((r) => [r.id, r]));
      return valid.flatMap((id) => {
        const r = byId.get(id);
        return r ? [toExtensionUser(r)] : [];
      });
    },

    async create(input) {
      const email = typeof input.email === 'string' ? input.email.toLowerCase().trim() : '';
      if (!EMAIL_RE.test(email)) {
        throw new Error('[Extensions] users.create(): invalid email');
      }
      const userName = typeof input.name === 'string' ? input.name.trim() : '';
      if (userName.length === 0 || userName.length > NAME_MAX) {
        throw new Error(
          `[Extensions] users.create(): name must be 1 to ${NAME_MAX} characters after trimming`
        );
      }
      try {
        const row = await db.transaction().execute(async (trx) => {
          // Core registration promotes the first user to admin when there is
          // none; this path must neither create nor promote.
          const admin = await trx
            .selectFrom('users')
            .select('id')
            .where('is_admin', '=', true)
            .limit(1)
            .executeTakeFirst();
          if (!admin) {
            throw new Error('[Extensions] users.create() needs an instance admin to exist first');
          }
          // email_verified_at defaults to NOW(), password_hash stays NULL.
          return trx
            .insertInto('users')
            .values({ email, name: userName, password_hash: null, is_admin: false })
            .returning(USER_COLUMNS)
            .executeTakeFirstOrThrow();
        });
        return toExtensionUser(row);
      } catch (err) {
        if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) throw new EmailExistsError();
        throw err;
      }
    },

    async clearPassword(userId) {
      if (typeof userId !== 'string' || !UUID_RE.test(userId)) return { cleared: false };
      const user = await db
        .selectFrom('users')
        .select(['is_admin', 'password_hash'])
        .where('id', '=', userId)
        .executeTakeFirst();
      if (!user) return { cleared: false };
      if (user.is_admin) {
        throw new UserNotAllowedError('[Extensions] users.clearPassword() refuses instance admins');
      }
      if (user.password_hash === null) return { cleared: false };
      // Guarded by is_admin = false again: an admin promoted in between is spared.
      const res = await db
        .updateTable('users')
        .set({ password_hash: null })
        .where('id', '=', userId)
        .where('is_admin', '=', false)
        .where('password_hash', 'is not', null)
        .executeTakeFirst();
      const cleared = Number(res.numUpdatedRows) > 0;
      if (cleared) {
        await auditLogService.record({
          action: 'user.password_cleared',
          organizationId: null,
          actor,
          metadata: { extension: name, userId },
        });
      }
      return { cleared };
    },
  };
}

export function createExtensionSessions(name: string): ExtensionSessions {
  const actor = { type: 'system' as const, id: null, label: `ext:${name}` };

  return {
    async create(userId, opts, request) {
      const ttlSeconds = opts?.ttlSeconds ?? TTL_MAX_SECONDS;
      if (
        !Number.isInteger(ttlSeconds) ||
        ttlSeconds < TTL_MIN_SECONDS ||
        ttlSeconds > TTL_MAX_SECONDS
      ) {
        throw new RangeError(
          `[Extensions] sessions.create(): ttlSeconds must be an integer between ${TTL_MIN_SECONDS} and ${TTL_MAX_SECONDS}`
        );
      }
      const user =
        typeof userId === 'string' && UUID_RE.test(userId)
          ? await db
              .selectFrom('users')
              .select(['id', 'email', 'disabled'])
              .where('id', '=', userId)
              .executeTakeFirst()
          : undefined;
      if (!user || user.disabled) {
        throw new UserNotAllowedError('[Extensions] sessions.create(): user is unknown or disabled');
      }

      // last_login first: onLoginSucceeded listeners fire as the session is created.
      await db.updateTable('users').set({ last_login: new Date() }).where('id', '=', user.id).execute();
      const session = await authenticationService.createSessionForUser(user.id, ttlSeconds);

      const userAgent = request?.headers['user-agent'];
      await auditLogService.record({
        action: 'auth.login_succeeded',
        organizationId: null,
        actor: { type: 'user', id: user.id, label: user.email },
        ip: request ? (request.ip ?? null) : undefined,
        userAgent: request ? (typeof userAgent === 'string' ? userAgent : null) : undefined,
        metadata: { method: 'extension', extension: name },
      });

      emitLoginSucceeded({ userId: user.id, flow: 'extension' });
      return { sessionId: session.sessionId, token: session.token, expiresAt: session.expiresAt };
    },

    async revoke(sessionId) {
      if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) return { revoked: 0 };
      // Row first, then the cache entry (same order as usersService.revokeAllSessions).
      const rows = await db.deleteFrom('sessions').where('id', '=', sessionId).returning('token').execute();
      for (const r of rows) await CacheManager.invalidateSession(r.token);
      if (rows.length > 0) {
        await auditLogService.record({
          action: 'auth.session_revoked',
          organizationId: null,
          actor,
          metadata: { extension: name, scope: 'session', sessionId, revoked: rows.length },
        });
      }
      return { revoked: rows.length };
    },

    async revokeAll(userId) {
      if (typeof userId !== 'string' || !UUID_RE.test(userId)) return { revoked: 0 };
      const revoked = await usersService.revokeAllSessions(userId);
      if (revoked > 0) {
        await auditLogService.record({
          action: 'auth.session_revoked',
          organizationId: null,
          actor,
          metadata: { extension: name, scope: 'user', userId, revoked },
        });
      }
      return { revoked };
    },
  };
}
