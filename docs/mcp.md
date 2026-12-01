# MCP endpoint

LogTide serves a read-only [Model Context Protocol](https://modelcontextprotocol.io) endpoint so AI agents (Claude Code, Cursor, and any MCP client) can search logs, follow traces and check alerts while debugging. The endpoint is part of the backend: there is nothing extra to deploy, on self-hosted or cloud.

- URL: `POST <api origin>/mcp`
- Transport: MCP Streamable HTTP, **stateless** (no session id, JSON responses), so it works behind several replicas
- `GET /mcp` and `DELETE /mcp` answer `405` with `Allow: POST`
- Read-only: no tool creates, edits, snoozes or deletes anything

## Credentials

Send the credential as `Authorization: Bearer <credential>` or as `X-API-Key: <credential>`.

| Credential | Format | Reach |
|---|---|---|
| Project API key, type `full` | `lp_` + 64 hex | its project: logs, traces and alerts |
| Project API key, type `write` | `lp_` + 64 hex | rejected with `403` (ingest-only keys cannot read) |
| Access token | `lta_` + 64 hex | the projects and data kinds chosen when it was created |

A user session token is **not** accepted on `/mcp`. The endpoint always requires a key or token, also when authentication is disabled.

API key origin and IP allowlists apply on `/mcp` exactly as on the rest of the API. A revoked project key behaves as on the REST API (it can stay valid for the length of the key verification cache). Access token revocation and expiry take effect immediately.

Failures before MCP handling:

| Status | When |
|---|---|
| `401` | no credential, or an unknown, revoked or expired one (with `WWW-Authenticate: Bearer`) |
| `403` | a `write` API key, or an origin or IP outside the key's allowlist |

Requests are rate limited per credential, with the same global limit as the rest of the API.

## Access tokens

An access token is an MCP-only credential (it does not authenticate the REST API). It has:

- an owner: an **organization** (created by owners and admins in Settings > Access tokens; it survives its creator leaving) or a **user** (created in Settings > Account > Access tokens)
- data kinds: any of `logs`, `traces`, `alerts`
- projects: a selection, or "all projects" (including projects created later)
- an optional expiry

The token is shown once at creation and cannot be retrieved afterwards. The reachable projects are resolved on every request:

- an organization token reaches the selected projects that still belong to the organization, or all of its non-deleted projects
- a personal token reaches the selected projects (or every project of every organization the user belongs to) **intersected with what the user can access right now**; a disabled or deleted user makes the token invalid
- soft-deleted projects are never reachable

Personal access tokens are not revoked by signing out of all sessions or by a password reset (those only end user sessions): revoke them from Account settings. Creating and revoking tokens is written to the audit log. Organization tokens are counted by the `access_tokens.max` capability (unlimited by default).

Management API, session auth, under `/api/v1/access-tokens`:

| Method and path | Purpose |
|---|---|
| `GET /`, `POST /`, `DELETE /:id` | personal tokens of the current user |
| `GET /organizations/:organizationId`, `POST /organizations/:organizationId`, `DELETE /organizations/:organizationId/:id` | organization tokens (owner and admin only) |

Create body: `name` (1 to 100 characters), `scopes` (at least one data kind), `allProjects` (boolean), `projectIds` (empty when `allProjects` is true, at least one otherwise), `expiresAt` (ISO date or `null`). The full token only appears in the create response.

## Client configuration

```json
{
  "mcpServers": {
    "logtide": {
      "type": "http",
      "url": "https://logs.example.com/mcp",
      "headers": {
        "Authorization": "Bearer lta_..."
      }
    }
  }
}
```

The dashboard shows the same snippet, with your instance URL, right after a token is created. With Claude Code:

```bash
claude mcp add --transport http logtide https://logs.example.com/mcp \
  --header "Authorization: Bearer lta_..."
```

## Reverse proxies

`/mcp` is served by the backend, not the frontend. If the frontend and the API share one origin behind a reverse proxy, route `/mcp` to the backend the same way as `/api` (the bundled `docker/docker-compose.traefik.yml` and the Vite dev proxy already do).

## Tools

`tools/list` only returns the tools whose data kind the credential has. All tools are annotated read-only and return their result as JSON text. A tool failure (unknown project, bad argument, missing data kind, invalid query) comes back as a tool result with `isError: true`, not as a protocol error; unexpected failures are reported as `Internal error` without details.

Every tool except `list_projects` takes `projectId`. It is optional when the credential reaches exactly one project and required otherwise. A project that does not exist and one outside the credential give the same `Project not found or not accessible` error.

Time ranges (`from`, `to`) are ISO 8601 with an offset. Without them the last hour is used; `from` must be before `to` and the range cannot exceed 31 days (longer ranges are rejected with `Time range cannot exceed 31 days`).

### `list_projects` (any credential)

No arguments. Returns `projects` (`id`, `name`, `organizationId`) and `dataKinds`. Call this first.

### Logs (data kind `logs`)

| Tool | Arguments | Notes |
|---|---|---|
| `search_logs` | `projectId`, `query`, `service`, `level[]`, `traceId`, `from`, `to`, `limit` (1 to 200, default 50), `cursor` | newest first; returns `logs`, `nextCursor`, `hasMore`; `query` is the LogTide query language (for example `error AND service:api`) |
| `get_log` | `projectId`, `logId` | the full record, never shortened |
| `get_log_context` | `projectId`, `logId`, `before` (0 to 50, default 10), `after` (0 to 50, default 10) | neighbouring logs, oldest first, returned as `before`, `current`, `after` |
| `list_services` | `projectId`, `from`, `to` | service names that wrote logs in the range |
| `top_errors` | `projectId`, `from`, `to`, `limit` (1 to 50, default 10) | most frequent error and critical messages, with counts |

`level` values: `debug`, `info`, `warn`, `error`, `critical`.

To keep an agent's context small, list results shorten a message over 2,000 characters (with a marker pointing to `get_log`) and replace metadata over 4,000 characters of JSON with `{ "_truncated": true, "keys": [...] }`.

### Traces (data kind `traces`)

| Tool | Arguments | Notes |
|---|---|---|
| `search_traces` | `projectId`, `service`, `errorsOnly`, `minDurationMs`, `from`, `to`, `limit` (1 to 100, default 20), `offset` (0 to 1000, default 0) | newest first, durations in milliseconds |
| `get_trace` | `projectId`, `traceId`, `includeLogs` (default true) | the trace and its spans; at most **500 spans** are returned, `spanCount` is the total and `spansTruncated` says whether spans were left out; with `includeLogs` and the `logs` data kind it also returns the logs carrying the trace id (shortened like in `search_logs`) |

### Alerts (data kind `alerts`)

| Tool | Arguments | Notes |
|---|---|---|
| `list_alert_rules` | `projectId`, `enabledOnly` | rules of the project plus organization-wide rules of its organization; without `projectId`, every reachable project |
| `get_alert_history` | `projectId`, `ruleId`, `limit` (1 to 100, default 20), `offset` (0 to 1000, default 0) | firings, newest first, returned as `history` and `total` |

Alert output is built field by field. A rule returns id, name, type, enabled flag, project (id and name, or organization-wide), condition (service, levels, threshold, time window, query, or the metric condition), state, last fired time and snooze time. Webhook URLs, email recipients, notification channels, metadata filters and delivery errors are never returned.

## Isolation rules

- A credential only sees the projects in its access context. Log and trace reads run inside the request context of one project, and alert reads inside the context of one organization (once per organization the credential reaches), so extension hooks see the organization, and for logs and traces the project, as on a REST request.
- Log ids must be UUIDs and `ruleId` too; JSON-RPC batch requests (arrays of more than one message) are rejected with `400`.
- Organization-wide alert rules of an organization are visible to a credential with the `alerts` data kind that reaches at least one project of it.
- **Alert redaction:** the observed value of an organization-wide firing counts logs of every project of the organization. When the credential does not reach all non-deleted projects of that organization, the firing keeps its time and threshold, but `value` is `null` and `valueRedacted` is `true`. When it reaches them all, the value is shown. Project-scoped firings always show their value, except metric rules: a metric rule can aggregate beyond its own project, so its value is treated as organization-wide unless the rule's query lists only projects the credential reaches.
- Metric alert firings expose only the observed value and the threshold, never labels or group keys.
- A project `full` key follows the same rules as a token that reaches that one project.

## Storage engines

The tools call the same query services as the dashboard, so they work on TimescaleDB, ClickHouse and MongoDB alike.
