import type { FastifyPluginAsync, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { OrgRole } from '@logtide/shared';
import type { HookRegistry } from '../hooks/registry.js';
import type { CronJobDefinition } from '../queue/abstractions/types.js';
import type {
  EntitlementInput,
  getOrganizationEntitlements,
} from '../modules/capabilities/entitlements-service.js';

/** Version of the extension API contract. Bump on breaking changes. */
export const EXTENSION_API_VERSION = 1;

/** Process an extension is being registered in. */
export type ExtensionProcess = 'server' | 'worker';

/** Prefixed logger handed to an extension (`[ext:<name>]`). */
export interface ExtensionLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** Route-level auth helpers for extension routes. */
export interface ExtensionAuth {
  /** Session auth (same as core `authenticate`): 401 without a valid session. */
  requireSession: preHandlerHookHandler;
  /**
   * Session auth + membership check on `:orgId`. Malformed orgId or non
   * member: 404 `{ error: 'not_found' }`; role not allowed: 403
   * `{ error: 'forbidden' }`. On success sets `request.extOrg`.
   */
  requireOrgRole(roles: OrgRole[]): preHandlerHookHandler[];
  /**
   * Session auth + instance admin check (`users.is_admin`, not disabled),
   * re-read on every request. No session: 401; not an admin or disabled:
   * 403 `{ error: 'forbidden' }`. On success sets `request.extAdmin`.
   */
  readonly requireInstanceAdmin: preHandlerHookHandler[];
  /**
   * Register a guard consulted before every login, registration, password
   * reset and instance provider sign-in. Inside register() only, at most once
   * per extension. See `LoginGuard`.
   */
  onLogin(guard: LoginGuard): void;
  /**
   * Observe successful sign-ins. Inside register() only; several listeners
   * (and several calls) are allowed. See `LoginSucceededListener`.
   */
  onLoginSucceeded(listener: LoginSucceededListener): void;
}

/** How the session was created. */
export type LoginSucceededFlow = 'login' | 'register' | 'provider' | 'extension';

export interface LoginSucceededEvent {
  userId: string;
  flow: LoginSucceededFlow;
}

/**
 * Called once per session created for a user (password login, registration
 * auto-login, instance provider sign-in, `sessions.create`), after the session
 * exists. Never awaited by the sign-in: a slow listener does not delay the
 * response, a listener that throws or rejects is logged and ignored. Not called
 * for session refreshes or session validation.
 */
export type LoginSucceededListener = (event: LoginSucceededEvent) => void | Promise<void>;

/** Flow a login guard is consulted for. */
export type LoginFlow = 'login' | 'register' | 'password_reset' | 'provider';

/** Answer of a login guard. `redirectUrl` must be an absolute http(s) URL, else it is dropped. */
export type LoginGuardResult = { allow: true } | { allow: false; redirectUrl?: string };

/**
 * Decides whether an email may sign in through a core flow. `email` is trimmed
 * and lowercased. Guards run in registration order and the first denial wins.
 * A guard that throws, returns anything else than a LoginGuardResult or does
 * not answer within 3000 ms counts as `{ allow: true }` (logged).
 */
export type LoginGuard = (input: {
  email: string;
  flow: LoginFlow;
}) => LoginGuardResult | Promise<LoginGuardResult>;

/** Queue job registered by an extension (populated by the worker runtime). */
export interface ExtensionJob {
  queue: string;
  handler: (data: unknown) => Promise<void>;
}

/** Cron registered by an extension. */
export type ExtensionCron = CronJobDefinition;

/**
 * Surface handed to an extension's register(). Members are added by the
 * runtime tasks that implement them.
 */
export interface ExtensionApi {
  /** Extension name (also its Postgres schema name and route prefix). */
  readonly name: string;
  /** Logger with an `[ext:<name>]` prefix. */
  readonly logger: ExtensionLogger;
  /** The core lifecycle hook registry. */
  readonly hooks: HookRegistry;
  /** Public frontend URL without trailing slash, null when FRONTEND_URL is unset. */
  readonly appUrl: string | null;
  /** Route-level auth helpers. */
  readonly auth: ExtensionAuth;
  /**
   * Register a Fastify plugin mounted under `/api/v1/ext/<name>`. The plugin
   * is encapsulated: parsers, hooks and decorators stay inside it. Routes
   * skip the global API key/session plugin, so each route must pick its own
   * auth (`api.auth.*`) or verify the request itself.
   */
  routes(plugin: FastifyPluginAsync): void;
  /** Values exposed under `extensions.<name>` in `GET /api/v1/auth/config`. */
  publicConfig(fn: () => Record<string, unknown> | Promise<Record<string, unknown>>): void;
  /**
   * Core database connection and the extension's own Postgres schema
   * (`schema` = extension name). Extension tables live only in that schema.
   */
  readonly database: { url: string; schema: string };
  /**
   * Register a folder of `.sql` migrations for the extension schema (at most
   * once). Applied by initExtensions after every register(), in file name
   * order, each file at most once, with search_path set to the schema.
   */
  migrate(dir: string): void;
  readonly entitlements: ExtensionEntitlements;
  readonly retention: ExtensionRetention;
  readonly orgs: ExtensionOrgs;
  readonly queue: ExtensionQueue;
  readonly mail: ExtensionMail;
  readonly admin: ExtensionAdmin;
  readonly users: ExtensionUsers;
  readonly sessions: ExtensionSessions;
}

/** One admin action of an extension, recorded as core action `ext.admin_action`. */
export interface ExtensionAuditEntry {
  /** Extension-specific action name, `^[a-z][a-z0-9_.]{1,62}$` (e.g. `grant_created`). */
  action: string;
  /** Organization the action is about; a malformed id is stored as null. */
  organizationId?: string | null;
  target?: { type: string; id: string | null };
  metadata?: Record<string, unknown>;
  outcome?: 'success' | 'failure';
}

/** Helpers for instance admin features of an extension. */
export interface ExtensionAdmin {
  /**
   * Write one row to the core audit log. With `request`, the actor is the
   * session user and ip/user agent come from the request; without it the
   * actor is `system` labelled `ext:<name>`. Rejects on an invalid action name.
   */
  audit(entry: ExtensionAuditEntry, request?: FastifyRequest): Promise<void>;
}

/** Background jobs and cron schedules. Queue names are `ext:<name>:<job>`. */
export interface ExtensionQueue {
  /** Register the handler of a job. Inside register() only; worker process runs it. */
  registerJob<T = unknown>(job: string, handler: (data: T) => Promise<void>): void;
  /** Enqueue a job of this extension. Completed and failed jobs are always removed. */
  enqueue<T = unknown>(
    job: string,
    data: T,
    opts?: { delayMs?: number; jobKey?: string }
  ): Promise<void>;
  /** Run a registered job on a cron expression. Inside register() only. */
  schedule(job: string, cronExpression: string): void;
}

/** Thrown by `mail.send` when SMTP_HOST is not configured. */
export class MailNotConfiguredError extends Error {
  constructor() {
    super('[Extensions] Mail is not configured (SMTP_HOST is unset)');
    this.name = 'MailNotConfiguredError';
  }
}

export interface ExtensionMailMessage {
  to: string | string[];
  subject: string;
  text: string;
  html?: string;
}

/** Outbound mail through the core SMTP settings. */
export interface ExtensionMail {
  send(msg: ExtensionMailMessage): Promise<void>;
}

/** Org entitlements, delegating to the core service with actor `ext:<name>`. */
export interface ExtensionEntitlements {
  get(orgId: string): ReturnType<typeof getOrganizationEntitlements>;
  set(orgId: string, inputs: EntitlementInput[]): Promise<{ updated: number }>;
  /** Remove the explicit override so the org inherits the default again. */
  reset(orgId: string, capability: string): Promise<{ removed: boolean }>;
}

/** Org retention policy, delegating to the core service with actor `ext:<name>`. */
export interface ExtensionRetention {
  get(orgId: string): Promise<Record<string, unknown>>;
  set(
    orgId: string,
    input: { retentionDays?: number; auditRetentionDays?: number | null }
  ): Promise<Record<string, unknown>>;
}

/** Roles an extension may grant. The owner role is never assigned or changed by extensions. */
export type ExtensionMemberRole = 'admin' | 'member';

/** Thrown when an operation would change or remove the organization owner. */
export class OwnerProtectedError extends Error {
  constructor(message = '[Extensions] The organization owner cannot be changed or removed') {
    super(message);
    this.name = 'OwnerProtectedError';
  }
}

/** Organization lookups and membership. Malformed ids behave like missing ones. */
export interface ExtensionOrgSummary {
  id: string;
  name: string;
  slug: string;
  createdAt: Date;
  owner: { userId: string; email: string };
}

export interface ExtensionOrgs {
  get(orgId: string): Promise<{ id: string; name: string } | null>;
  /**
   * Summaries of several orgs, in the order of their first occurrence in
   * `orgIds`. Missing or malformed ids are skipped, duplicates collapsed.
   * More than 500 distinct ids throws a RangeError.
   */
  getMany(orgIds: string[]): Promise<ExtensionOrgSummary[]>;
  listOwnersAndAdmins(
    orgId: string
  ): Promise<Array<{ userId: string; email: string; role: 'owner' | 'admin' }>>;
  /**
   * Organizations created before `before` where no member has signed in at or
   * after `before` (an organization without members counts as inactive).
   * `lastMemberLoginAt` is the latest sign-in of any member, null when none ever
   * signed in. Ordered by id ascending; `afterId` is an exclusive cursor (pass
   * the last id of the previous page). `limit` defaults to 200; above 500 throws
   * a RangeError. A malformed `afterId` or an invalid `before` throws.
   */
  listInactive(input: {
    before: Date;
    limit?: number;
    afterId?: string;
  }): Promise<Array<{ id: string; name: string; createdAt: Date; lastMemberLoginAt: Date | null }>>;
  /**
   * Organizations a user belongs to with their role, ordered by organization
   * id. Unknown or malformed user id: [].
   */
  listForUser(userId: string): Promise<Array<{ id: string; role: OrgRole }>>;
  /** Exact slug match. Unknown slug: null. */
  getBySlug(slug: string): Promise<{ id: string; name: string; slug: string } | null>;
  /** Every member with email and name, owner first. Malformed id: []. */
  listMembers(
    orgId: string
  ): Promise<Array<{ userId: string; email: string; name: string; role: OrgRole }>>;
  /**
   * Add a user to an org. Never changes an existing membership: an existing
   * member gives `{ added: false, role: <current role> }`. Ignores the user's
   * organization limit (it counts created orgs, not memberships). Unknown or
   * malformed org or user throws; any role other than admin or member is a TypeError.
   */
  addMember(
    orgId: string,
    userId: string,
    role: ExtensionMemberRole
  ): Promise<{ added: boolean; role: OrgRole }>;
  /**
   * Change a member's role. Same role or non-member: `{ changed: false }`.
   * The owner throws OwnerProtectedError.
   */
  setMemberRole(
    orgId: string,
    userId: string,
    role: ExtensionMemberRole
  ): Promise<{ changed: boolean }>;
  /** Remove a member. Non-member: `{ removed: false }`. The owner throws OwnerProtectedError. */
  removeMember(orgId: string, userId: string): Promise<{ removed: boolean }>;
}

/** A user account as extensions see it (no secrets, no hashes). */
export interface ExtensionUser {
  id: string;
  email: string;
  name: string;
  disabled: boolean;
  /** True when a local password is set. */
  hasPassword: boolean;
  emailVerified: boolean;
  isInstanceAdmin: boolean;
}

/** Thrown by `users.create` when the email is already taken. */
export class EmailExistsError extends Error {
  constructor(message = '[Extensions] A user with this email already exists') {
    super(message);
    this.name = 'EmailExistsError';
  }
}

/** Thrown when the operation is refused for this user (disabled, unknown, or an instance admin). */
export class UserNotAllowedError extends Error {
  constructor(message = '[Extensions] Operation not allowed for this user') {
    super(message);
    this.name = 'UserNotAllowedError';
  }
}

/** User lookups and provisioning. Malformed ids and emails behave like missing ones. */
export interface ExtensionUsers {
  /** Case-insensitive, trimmed lookup. Unknown or malformed email: null. */
  getByEmail(email: string): Promise<ExtensionUser | null>;
  /**
   * Users in the order of their first occurrence in `userIds`. Missing or
   * malformed ids are skipped, duplicates collapsed. More than 500 distinct
   * ids throws a RangeError.
   */
  getMany(userIds: string[]): Promise<ExtensionUser[]>;
  /**
   * Create a verified user without a password and without admin rights,
   * whatever the signup setting says. Throws EmailExistsError when the email
   * is taken, and a plain Error when the instance has no admin yet (it never
   * creates or promotes the first admin).
   */
  create(input: { email: string; name: string }): Promise<ExtensionUser>;
  /**
   * Remove the local password. `cleared` is false when there was none.
   * Instance admins are refused with UserNotAllowedError.
   */
  clearPassword(userId: string): Promise<{ cleared: boolean }>;
}

export interface ExtensionSession {
  sessionId: string;
  token: string;
  expiresAt: Date;
}

/** Login sessions, the same ones the core issues on login. */
export interface ExtensionSessions {
  /**
   * Open a session for a user (default 30 days, `ttlSeconds` 60 to 2592000,
   * else RangeError). Updates `last_login` and writes an `auth.login_succeeded`
   * audit row with `metadata.method = 'extension'`. A disabled or unknown user
   * throws UserNotAllowedError. With `request`, ip and user agent are recorded.
   */
  create(
    userId: string,
    opts?: { ttlSeconds?: number },
    request?: FastifyRequest
  ): Promise<ExtensionSession>;
  /** Close one session at once. Unknown or malformed id: `{ revoked: 0 }`. */
  revoke(sessionId: string): Promise<{ revoked: number }>;
  /** Close every session of a user. */
  revokeAll(userId: string): Promise<{ revoked: number }>;
}

export interface LogtideExtension {
  /** Must match ^[a-z][a-z0-9_]{1,30}$ */
  name: string;
  apiVersion: number;
  register(api: ExtensionApi): void | Promise<void>;
}
