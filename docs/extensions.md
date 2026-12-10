# Extensions

An extension is an ES module that adds routes, database tables, background jobs and settings pages to a LogTide instance without changing the LogTide source. Operators who host LogTide for other people use extensions to add features of their own on top of the core.

Without `LOGTIDE_EXTENSIONS` set, nothing is loaded and LogTide behaves exactly as before.

A complete working example is in [`docs/examples/extension-example.mjs`](examples/extension-example.mjs).

## Loading extensions

Set `LOGTIDE_EXTENSIONS` to a comma-separated list of module paths. Set it for both the `backend` and the `worker` process: the server mounts routes and public config, the worker runs jobs and crons, and both apply migrations at boot.

```
LOGTIDE_EXTENSIONS=/opt/logtide/ext/first.mjs,/opt/logtide/ext/second.mjs
```

Any failure (missing file, bad shape, wrong or reserved name, wrong `apiVersion`, duplicate name, an error thrown from `register()` or from a migration) aborts startup with a message starting with `[Extensions]`. This is the same policy as `HOOKS_MODULES`.

## Module shape

The module default-exports an object:

```js
export default {
  name: 'example',   // must match ^[a-z][a-z0-9_]{1,30}$
  apiVersion: 1,     // must equal EXTENSION_API_VERSION
  register(api) {},  // may be async
};
```

`name` is used as the Postgres schema name, the route prefix and the prefix of queue names, so it must be unique across loaded extensions. The names `public`, `information_schema` and `graphile_worker`, and every name starting with `pg_`, are reserved because they collide with Postgres or core schemas; an extension using one is rejected at boot.

## API version and compatibility

`EXTENSION_API_VERSION` is currently `1`. An extension whose `apiVersion` differs from the running core's value is rejected at boot. The version is bumped only on breaking changes to the contract below (a removed or changed member). New members may be added without a bump, so an extension should only rely on members documented here.

## No internal backend imports

An extension must not import anything from the backend source tree (`packages/backend/src/...`), which has no stability guarantee. Everything it needs is on the `api` object passed to `register()`. TypeScript authors can use the types in `packages/backend/src/extensions/types.ts` as type-only imports, or copy those declarations into their own project: an extension does not need the backend source to build or run. The module can import its own dependencies (for example a database driver) like any other Node module.

## The `ExtensionApi` object

`register(api)` receives the following members. The registration methods (`routes`, `publicConfig`, `migrate`, `queue.registerJob`, `queue.schedule`) throw once registration has finished, that is after the `register()` of every loaded extension has returned (one shared flag for all extensions, not one per extension), and `migrate()` and `publicConfig()` may be called only once per extension. The other members can be used at any time.

| Member | Signature | Notes |
|---|---|---|
| `name` | `readonly string` | The extension name |
| `logger` | `{ debug, info, warn, error }(...args)` | Prefixed with `[ext:<name>]` |
| `hooks` | `HookRegistry` | The core lifecycle hook registry |
| `appUrl` | `readonly string \| null` | Public frontend URL without trailing slash, `null` when `FRONTEND_URL` is unset |
| `auth` | `ExtensionAuth` | Route-level auth helpers, see below |
| `routes` | `routes(plugin: FastifyPluginAsync): void` | Mount a Fastify plugin under `/api/v1/ext/<name>` |
| `publicConfig` | `publicConfig(fn: () => Record<string, unknown> \| Promise<Record<string, unknown>>): void` | Values exposed under `extensions.<name>` in `GET /api/v1/auth/config` (the `extensions` key is omitted when no extension contributes) |
| `database` | `readonly { url: string; schema: string }` | Core connection string and the extension's own schema (equal to `name`) |
| `migrate` | `migrate(dir: string): void` | Register a folder of `.sql` migrations |
| `entitlements` | `{ get, set, reset }` | Organization entitlements |
| `retention` | `{ get, set }` | Organization retention policy |
| `orgs` | `{ get, getMany, listOwnersAndAdmins, listInactive, listForUser, getBySlug, listMembers, addMember, setMemberRole, removeMember }` | Organization lookups and membership |
| `queue` | `{ registerJob, enqueue, schedule }` | Background jobs and crons |
| `mail` | `{ send }` | Outbound mail |
| `admin` | `{ audit }` | Audit log entries for instance admin actions |
| `users` | `{ getByEmail, getMany, create, clearPassword }` | User lookups and provisioning |
| `sessions` | `{ create, revoke, revokeAll }` | Login sessions |

### Prefixes at a glance

| What | Value |
|---|---|
| Route prefix | `/api/v1/ext/<name>` |
| Postgres schema | `<name>` |
| Queue and cron name | `ext:<name>:<job>` |
| Audit actor | `ext:<name>` |
| Audit action of `admin.audit` | `ext.admin_action` (`metadata.extension`, `metadata.action`) |
| Log prefix | `[ext:<name>]` |

BullMQ does not allow `:` in queue names, so the Redis backend stores `ext:<name>:<job>` with each `:` mapped to `__`. You always use the `ext:` form in code and logs.

### `routes(plugin)`

The plugin is a regular Fastify plugin, registered encapsulated: content type parsers, hooks and decorators you add inside it never affect core routes (for example you can register a raw-body JSON parser for a webhook). Everything is mounted under `/api/v1/ext/<name>`.

Extension routes skip the global API key and session plugin. A route with no auth of its own is therefore public. Each route must use `api.auth.*` below or verify the request itself (for example a webhook signature).

### `auth`

```ts
interface ExtensionAuth {
  requireSession: preHandlerHookHandler;
  requireOrgRole(roles: OrgRole[]): preHandlerHookHandler[];
  requireInstanceAdmin: preHandlerHookHandler[];
  onLogin(guard: LoginGuard): void;
  onLoginSucceeded(listener: (event: { userId: string; flow: 'login' | 'register' | 'provider' | 'extension' }) => void | Promise<void>): void;
}
```

- `requireSession`: session auth, same as the core. `401` without a valid session.
- `requireOrgRole(roles)`: use as `preHandler`. Authenticates the session, then checks membership on the `:orgId` route parameter. A malformed UUID or a user who is not a member answers `404 { "error": "not_found" }`; a member whose role is not in `roles` answers `403 { "error": "forbidden" }`. On success `request.extOrg` is `{ id, role }`.

- `requireInstanceAdmin`: use as `preHandler` on routes for instance administrators (the users who see the admin section of the app). Authenticates the session, then reads `users.is_admin` and `users.disabled` on every request, so an administrator who loses the flag or is disabled is refused on their next request. `401` without a valid session, `403 { "error": "forbidden" }` for anyone else. On success `request.extAdmin` is `{ userId, email }`.

- `onLogin(guard)`: register a login guard, inside `register()` only and at most once per extension (otherwise it throws with an `[Extensions]` prefix). The guard receives `{ email, flow }` and returns (or resolves to) `{ allow: true }` or `{ allow: false, redirectUrl? }`. The `email` is trimmed and lowercased. `flow` says which core flow asked:
  - `'login'`: `POST /auth/login` only, checked before the password is verified.
  - `'register'`: `POST /auth/register`, checked before the account is created.
  - `'password_reset'`: reset requests (a denied email gets the usual `202` and no email) and reset confirmations (the token is not consumed).
  - `'provider'`: instance OIDC and LDAP sign-ins. It runs after the provider has authenticated the user and before any user is created or linked. Both the email the provider asserts and the email of an already linked account are checked.

  A denial answers `401 { "error": "Sign in with single sign-on to continue", "code": "sso_required", "redirectUrl"? }` and creates no session; the OIDC callback redirects to `redirectUrl` instead. A denied `POST /auth/login` writes an `auth.login_failed` audit row with `metadata.reason = "sso_required"`. Guards run in registration order and the first denial wins. A guard that throws, returns anything else, or does not answer within 3000 ms counts as `{ allow: true }` and is logged with an `[ext:<name>]` prefix. Several guards that hang add up, 3 seconds each. A `redirectUrl` that is not an absolute `http:` or `https:` URL is dropped. Guards also apply to instance administrators, so a guard that denies every email also blocks administrator sign-in; the only way out is disabling the extension.

  The guard runs before the password check, so its answer is observable by anyone who knows an email address. Decide on policy (for example the email domain) and do not reveal whether an account exists.

- `onLoginSucceeded(listener)`: observe successful sign-ins, inside `register()` only (otherwise it throws with an `[Extensions]` prefix). Unlike `onLogin` it can be called several times, and it cannot veto anything. The listener receives `{ userId, flow }` once per session the core creates for a user, after the session exists and after `users.last_login` was updated. `flow` is `'login'` (password login), `'register'` (the auto-login after registration), `'provider'` (instance OIDC and LDAP sign-ins) or `'extension'` (`sessions.create`). It is not called for a wrong password, a denied guard, a session refresh or the validation of an existing session, and a password reset confirmation does not sign anyone in, so it does not fire either. The event fires as the last step of the sign-in, so a sign-in that ends in an error never reports. The listener is detached from the request and runs outside the request context, as the system (no user, no organization, no request id of the sign-in): the response never waits for it, a slow or never-resolving listener changes nothing, and a listener that throws or rejects is logged with an `[ext:<name>]` prefix and ignored. Delivery is in-process and best effort: an event is lost if the process stops right after the sign-in, so do not rely on it as the only trigger of something that must happen.

`OrgRole` is `'owner' | 'admin' | 'member'`.

### `publicConfig(fn)`

`fn` is called on every `GET /api/v1/auth/config` and its result appears under `extensions.<name>`. The endpoint is unauthenticated, so return only values that are safe to show to anyone. If `fn` throws, the error is logged and that extension is left out of the response. When no extension registered a public config (or every registered `fn` threw), the `extensions` key is omitted from the response entirely, so read it as `cfg.extensions?.<name>`.

### `database` and `migrate(dir)`

`database.url` is the core connection string; `database.schema` is the extension's schema. Extension tables live only in that schema. Open your own connection with a driver of your choice.

`migrate(dir)` registers a folder of `.sql` files. After all extensions have registered, the runtime creates the schema if needed and applies the files in file name order, each file at most once, recording applied names in `<schema>.schema_migrations`. The server and the worker booting together are serialized, so every file is applied once.

Limits you need to know:

- All files of one run are applied in a single transaction, with a savepoint per file, under a transaction-level advisory lock. If a file fails, that file is rolled back, the files before it stay applied, and startup aborts naming the file.
- Because of that, files must not contain `BEGIN`, `COMMIT` or `ROLLBACK`, cannot use `CREATE INDEX CONCURRENTLY`, and cannot add an enum value and use it in a later file of the same run.
- `search_path` during a migration is the extension schema only. Reference core tables and functions in `public` with a schema qualifier (`public.organizations`, `public.some_function()`).
- A file may contain several statements.

### `entitlements`

Delegates to the core entitlement service, recorded with actor `ext:<name>`.

```ts
get(orgId: string): ReturnType<typeof getOrganizationEntitlements>
set(orgId: string, inputs: EntitlementInput[]): Promise<{ updated: number }>
reset(orgId: string, capability: string): Promise<{ removed: boolean }>
```

`reset` removes the explicit override so the organization inherits the default again.

Capability cache invalidation after `set` and `reset` is per process: the API process sees the change at once, but the worker process (uptime scheduler, background jobs) keeps its cached value until the capability cache TTL (5 minutes) expires. For `organization.active` this means ingestion resumes immediately while uptime checks of a just-resumed organization can lag by up to 5 minutes.

### `retention`

Delegates to the core retention service, recorded with actor `ext:<name>`.

```ts
get(orgId: string): Promise<Record<string, unknown>>
set(orgId: string, input: { retentionDays?: number; auditRetentionDays?: number | null }): Promise<Record<string, unknown>>
```

### `orgs`

Organization lookups and membership. A malformed id behaves like a missing one.

```ts
get(orgId: string): Promise<{ id: string; name: string } | null>
getMany(orgIds: string[]): Promise<Array<{
  id: string; name: string; slug: string; createdAt: Date;
  owner: { userId: string; email: string };
}>>
listOwnersAndAdmins(orgId: string): Promise<Array<{ userId: string; email: string; role: 'owner' | 'admin' }>>
listInactive(input: { before: Date; limit?: number; afterId?: string }): Promise<Array<{
  id: string; name: string; createdAt: Date; lastMemberLoginAt: Date | null;
}>>
listForUser(userId: string): Promise<Array<{ id: string; role: OrgRole }>>
getBySlug(slug: string): Promise<{ id: string; name: string; slug: string } | null>
listMembers(orgId: string): Promise<Array<{ userId: string; email: string; name: string; role: OrgRole }>>
addMember(orgId: string, userId: string, role: 'admin' | 'member'): Promise<{ added: boolean; role: OrgRole }>
setMemberRole(orgId: string, userId: string, role: 'admin' | 'member'): Promise<{ changed: boolean }>
removeMember(orgId: string, userId: string): Promise<{ removed: boolean }>
```

- `getBySlug` matches the slug exactly and gives `null` for an unknown one. `listMembers` returns every member with email and name, owner first, and `[]` for a malformed id.
- `getMany` returns the organizations in the order of their first occurrence in `orgIds`; unknown and malformed ids are skipped and duplicates collapsed. It accepts at most 500 distinct ids and throws a `RangeError` above that, so page larger lists.

- `listInactive` returns organizations created before `before` where no member signed in at or after `before` (`users.last_login`); an organization without members counts as inactive. `lastMemberLoginAt` is the latest sign-in of any member, `null` when none ever signed in. Rows come ordered by id ascending, `afterId` is an exclusive cursor (pass the last id of the previous page), `limit` defaults to 200 and a value above 500 throws a `RangeError`. It runs as the system and sees every organization, like the other `orgs` methods.
- `listForUser` returns the organizations a user belongs to with their role, ordered by organization id, and `[]` for an unknown or malformed user id.
- `addMember` never changes an existing membership: an existing member gives `{ added: false, role }` with the current role. It ignores the user's organization limit, which counts created orgs, not memberships. Unknown or malformed org or user throws; a role other than `admin` or `member` throws a `TypeError`.
- `setMemberRole` returns `{ changed: false }` for a non-member or an unchanged role, and `removeMember` returns `{ removed: false }` for a non-member. For the owner both throw `OwnerProtectedError`, exported from the extension types module.
- Member writes are audited with the core actions `user.added`, `user.role_changed` and `user.removed`, recorded with a system actor labelled `ext:<name>`.
- Owners can never be added, changed or removed by an extension.

### `users`

These primitives (`auth.onLogin`, `users`, `sessions` and the member writes of `orgs`) give an extension full control of access: it can create accounts, open and close sessions, remove passwords, change who belongs to an organization and veto sign-ins. Extensions are trusted operator code that runs inside the backend process. Only install extensions you would give that control to.

```ts
getByEmail(email: string): Promise<ExtensionUser | null>
getMany(userIds: string[]): Promise<ExtensionUser[]>
create(input: { email: string; name: string }): Promise<ExtensionUser>
clearPassword(userId: string): Promise<{ cleared: boolean }>
// ExtensionUser: { id, email, name, disabled, hasPassword, emailVerified, isInstanceAdmin }
```

- `getByEmail` trims and lowercases the email; unknown or malformed emails give `null`. `getMany` follows the rules of `orgs.getMany` (first-occurrence order, skips missing or malformed ids, at most 500 distinct ids, else `RangeError`).
- `create` makes a verified user with no password and no admin rights, whatever the signup setting says. It rejects with `EmailExistsError` when the email is taken, with a plain `[Extensions]` error when the email is malformed, with a plain `[Extensions]` error when `name` is empty after trimming or longer than 255 characters, and with a plain `[Extensions]` error when the instance has no admin yet: it never creates or promotes the first admin.
- `clearPassword` removes the local password. `cleared` is `false` when there was none. Instance admins are refused with `UserNotAllowedError` and keep their password. A call that cleared a password writes a `user.password_cleared` audit row.
- `EmailExistsError` and `UserNotAllowedError` are exported from the extension types module.

### `sessions`

```ts
create(userId: string, opts?: { ttlSeconds?: number }, request?: FastifyRequest): Promise<{ sessionId: string; token: string; expiresAt: Date }>
revoke(sessionId: string): Promise<{ revoked: number }>
revokeAll(userId: string): Promise<{ revoked: number }>
```

- `create` opens the same kind of session a login does (30 days by default). `ttlSeconds` must be an integer from 60 to 2592000, else `RangeError`. A disabled or unknown user rejects with `UserNotAllowedError` and no session is created. It updates `last_login` and writes an `auth.login_succeeded` audit row with `metadata.method = "extension"` and `metadata.extension = "<name>"`; pass `request` to record the IP address and user agent.
- `revoke` closes one session at once and returns `{ revoked: 0 }` for an unknown or malformed id. `revokeAll` closes every session of a user. A call that closed at least one session writes an `auth.session_revoked` audit row (`metadata.revoked` holds the count). Both `clearPassword` and the revocations are recorded with the system actor `ext:<name>` and `metadata.extension = "<name>"`.

### `queue`

```ts
registerJob<T>(job: string, handler: (data: T) => Promise<void>): void
enqueue<T>(job: string, data: T, opts?: { delayMs?: number; jobKey?: string }): Promise<void>
schedule(job: string, cronExpression: string): void
```

- `job` must match `^[a-z][a-z0-9_-]{0,62}$` (so no `:`) and must not contain `__`: it becomes part of the queue name, and the Redis backend maps `:` to `__`. `registerJob`, `schedule` and `enqueue` throw (or reject) on any other name.
- `registerJob` and `schedule` work inside `register()` only. The handler runs in the worker process. Registering the same job name twice throws.
- `schedule` runs a job on a cron expression (five-field syntax). The job must be registered with `registerJob` by the same extension, before or after the `schedule` call but within the same `register()`; otherwise startup aborts. Scheduling the same job twice throws. The job is enqueued with an empty payload, and the cron is registered in the worker process. The cron expression is passed through to the queue backend unvalidated: a malformed expression is reported by the queue backend when the worker registers or runs the cron, not by `schedule()`.
- `enqueue` adds a job to its queue from any process. `jobKey` deduplicates; `delayMs` delays execution. Completed and failed jobs are always removed.
- The queue name of a job is `ext:<name>:<job>`.

### `mail`

```ts
send(msg: { to: string | string[]; subject: string; text: string; html?: string }): Promise<void>
```

Sends through the core SMTP settings. It rejects with `MailNotConfiguredError` when `SMTP_HOST` is unset.

### `admin`

```ts
audit(
  entry: {
    action: string;                  // ^[a-z][a-z0-9_.]{1,62}$, for example 'grant_created'
    organizationId?: string | null;
    target?: { type: string; id: string | null };
    metadata?: Record<string, unknown>;
    outcome?: 'success' | 'failure'; // default 'success'
  },
  request?: FastifyRequest
): Promise<void>
```

Writes one row to the core audit log with the action `ext.admin_action`, category `config_change`. The extension name and `entry.action` are stored in `metadata.extension` and `metadata.action` (they win over keys of the same name in `entry.metadata`). Pass the route's `request` for actions done by a person: the actor is the session user, and the IP address and user agent come from that request. Without `request` (jobs, crons) the actor is `system` with the label `ext:<name>`. A malformed `organizationId` is stored as `null`. An invalid `action` rejects with an `[Extensions]` error and writes nothing.

## Frontend extensions

The frontend has a registry at `packages/frontend/src/lib/extensions/`. In the stock build `index.ts` exports an empty `extensions` array. A custom build replaces that file (for example by copying an overlay over it before `pnpm build`) with its own list of `FrontendExtension` objects:

```ts
interface FrontendExtension {
  name: string;
  /** Receives the auth config; the backend values are under cfg.extensions[name]. */
  isEnabled(cfg: AuthConfig): boolean;
  settingsNav?: ExtensionSettingsItem[];
  /** Where the Usage page upgrade buttons point. */
  upgradeTarget?: { href: string };
  /** Pages in the instance admin navigation. */
  adminNav?: ExtensionAdminItem[];
  /** Sections on the instance admin organization page. */
  adminOrgPanels?: ExtensionAdminOrgPanel[];
  /** Login page hook: where to send a typed email instead of the password form. */
  loginDiscovery?: (email: string) => Promise<{ redirectUrl: string } | null>;
}

interface ExtensionSettingsItem extends SettingsNavItem {
  group: 'Account' | 'Organization' | 'Data' | 'Notifications';
  after?: string;      // id of the core item to insert after; absent = end of the group
  keywords?: string[]; // extra command palette search words
}
```

```ts
interface ExtensionAdminItem {
  id: string;
  label: string;
  href: string;          // must start with /dashboard/admin/ext/<name>
  icon: Component;
  group?: 'Instance' | 'Manage' | 'Cloud'; // default 'Cloud'
  after?: string;        // href of a core item of the group to insert after; absent = end of the group
  keywords?: string[];   // extra command palette search words
}

interface ExtensionAdminOrgPanel {
  id: string;            // the section anchor is ext-<name>-<id>
  label: string;         // entry in the organization section navigation
  component: Component<{ orgId: string }>;
}
```

Only extensions whose `isEnabled(cfg)` returns true contribute. Their `settingsNav` items appear in the settings navigation and the command palette. The first active extension that defines `upgradeTarget` decides where the Usage page upgrade buttons point. Their `adminNav` items appear in the instance admin navigation (the `Cloud` group is created only when an item lands in it) and in the command palette for instance administrators only; an item whose `href` is outside `/dashboard/admin/ext/<name>` is ignored with a console warning, and so is an item whose `href` was already used (the first one wins). Organization panels with an `id` already used by the same extension are ignored the same way. When no registered extension has `adminNav` or `adminOrgPanels`, the admin screens do not request the auth config at all. Their `adminOrgPanels` are rendered on the instance admin organization page, before the danger zone, each with the organization id as `orgId`; a panel that throws shows an error line in its own section and leaves the rest of the page working. Admin pages are SvelteKit routes under `src/routes/dashboard/admin/ext/<name>/`, so they inherit the admin layout and its guard: nothing renders for users who are not instance administrators. Their backend routes should use `api.auth.requireInstanceAdmin`. Pages themselves are ordinary SvelteKit routes added by the same overlay. `loginDiscovery(email)` makes the login page two steps: the user types an email first, and the page calls `loginDiscovery` of the active extensions in order. The first answer with a `redirectUrl` shows a `Continue with single sign-on` button that opens that URL when clicked, next to a `Sign in with a password instead` link that reveals the password form; `null` shows the password form (and the LDAP form as before). A rejection, no answer within 4 seconds, or a `redirectUrl` that is not an absolute `http:` or `https:` URL (checked with `safeExternalUrl`) counts as no answer. A `sso_required` denial with a `redirectUrl` on password login or on the LDAP form shows the error together with the same `Continue with single sign-on` button; the browser is never sent anywhere without a click. Without an extension that provides `loginDiscovery` the login page is unchanged. A typical `isEnabled` reads the extension's `publicConfig` values:

```ts
isEnabled: (cfg) => cfg.extensions?.example?.enabled === true
```

## Related

- [Hosting LogTide for others](cloud-seams.md): environment variables for operators who run LogTide for other people.
