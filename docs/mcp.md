# MCP endpoint

LogTide serves a [Model Context Protocol](https://modelcontextprotocol.io) endpoint so AI agents (Claude Code, Cursor, and any MCP client) can search logs, follow traces, query metrics, check alerts, triage errors and incidents, and, when you allow it, act on them. The endpoint is part of the backend: there is nothing extra to deploy, on self-hosted or cloud.

- URL: `POST <api origin>/mcp`
- Transport: MCP Streamable HTTP, stateless (no session id, JSON responses), so it works behind several replicas
- `GET /mcp` and `DELETE /mcp` answer `405` with `Allow: POST`
- Read-only by default. Write tools exist for five data kinds and appear only when the token creator turned writing on for that kind (see [Write access](#write-access))
- No tool deletes anything, with any credential

## Credentials

Send the credential as `Authorization: Bearer <credential>` or as `X-API-Key: <credential>`.

| Credential | Format | Reach |
|---|---|---|
| Project API key, type `full` | `lp_` + 64 hex | its project: `logs`, `traces`, `metrics` and `alerts`, read only |
| Project API key, type `write` | `lp_` + 64 hex | rejected with `403` (ingest-only keys cannot read) |
| Access token | `lta_` + 64 hex | the projects, data kinds and write grants chosen when it was created |

A project API key never writes through MCP and cannot read the other data kinds (security, errors, monitoring, dashboards, sessions). Use an access token for those.

A user session token is not accepted on `/mcp`. The endpoint always requires a key or token, also when authentication is disabled.

API key origin and IP allowlists apply on `/mcp` exactly as on the rest of the API. A revoked project key behaves as on the REST API (it can stay valid for the length of the key verification cache). Access token revocation and expiry take effect immediately.

Failures before MCP handling:

| Status | When |
|---|---|
| `401` | no credential, or an unknown, revoked or expired one (with `WWW-Authenticate: Bearer`) |
| `403` | a `write` API key, or an origin or IP outside the key's allowlist |

Requests are rate limited per credential, with the same global limit as the rest of the API. Write tools have a lower limit of their own (see [Limits](#limits)).

## Access tokens

An access token is an MCP-only credential (it does not authenticate the REST API). It has:

- an owner: an organization (created by owners and admins in Settings > Access tokens; it survives its creator leaving) or a user (created in Settings > Account > Access tokens)
- data kinds, each either read or read and write: `logs`, `traces`, `alerts`, `metrics`, `security`, `errors`, `monitoring`, `dashboards`, `sessions`. Only `alerts`, `security`, `errors`, `monitoring` and `dashboards` can be writable
- projects: a selection, or "all projects" (including projects created later)
- an optional expiry

The token is shown once at creation and cannot be retrieved afterwards. Tokens that existed before write grants were introduced stay read-only. Write grants are fixed at creation: to change them, create a new token and revoke the old one.

The reachable projects are resolved on every request:

- an organization token reaches the selected projects that still belong to the organization, or all of its non-deleted projects
- a personal token reaches the selected projects (or every project of every organization the user belongs to) intersected with what the user can access right now; a disabled or deleted user makes the token invalid
- soft-deleted projects are never reachable

Personal access tokens are not revoked by signing out of all sessions or by a password reset (those only end user sessions): revoke them from Account settings. Creating and revoking tokens is written to the audit log. Organization tokens are counted by the `access_tokens.max` capability (unlimited by default).

Management API, session auth, under `/api/v1/access-tokens`:

| Method and path | Purpose |
|---|---|
| `GET /`, `POST /`, `DELETE /:id` | personal tokens of the current user |
| `GET /organizations/:organizationId`, `POST /organizations/:organizationId`, `DELETE /organizations/:organizationId/:id` | organization tokens (owner and admin only) |

Create body: `name` (1 to 100 characters), `scopes` (at least one data kind), `writeScopes` (a subset of `scopes` limited to the writable kinds, default empty), `allProjects` (boolean), `projectIds` (empty when `allProjects` is true, at least one otherwise), `expiresAt` (ISO date or `null`). The full token only appears in the create response.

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

A project API key goes in the same place, for example `"Authorization": "Bearer lp_..."` or an `X-API-Key` header.

## Reverse proxies

`/mcp` is served by the backend, not the frontend. If the frontend and the API share one origin behind a reverse proxy, route `/mcp` to the backend the same way as `/api` (the bundled `docker/docker-compose.traefik.yml` and the Vite dev proxy already do).

## Tools

`tools/list` only returns the tools the credential can use: a data kind it does not have hides that kind's tools, and a kind it cannot write hides that kind's write tools. Every tool declares `readOnlyHint` (true for reads, false for writes). Results are JSON text. A tool failure (unknown project, bad argument, missing data kind or write grant, invalid query, rate limit) comes back as a tool result with `isError: true`, not as a protocol error; unexpected failures are reported as `Internal error` without details.

### Choosing the project

Tools that read project data take `projectId`. It is optional when the credential reaches exactly one project and required otherwise. A project that does not exist and one outside the credential give the same `Project not found or not accessible` error. Tools on organization-level objects (channels, members, saved searches, detection packs) take `organizationId`, optional when the credential reaches exactly one organization. Creates follow the same split: most take a project, while `create_saved_search` and `enable_detection_pack` take an organization.

Single-item tools (`get_log`, `get_monitor`, `get_incident`, ...) load the item and check its organization and project against the credential. An item of another project or organization gives `not found or not accessible`, the same as an id that does not exist.

Time ranges (`from`, `to`) are ISO 8601 with an offset. Tools with `from` and `to` cap the range at 31 days and require `from` before `to`; longer ranges are rejected with `Time range cannot exceed 31 days`. Default windows when `from` is omitted: the last hour for logs, traces and metrics; the last 24 hours for sessions, web vitals, detections and the security overview. `list_error_groups` has no default window and lists groups of any age. Single-item reads are not limited by that window. Each tool row below states its default where it applies.

### `list_projects` (any credential)

No arguments. Returns `projects` (`id`, `name`, `organizationId`), `dataKinds` (what the credential can read) and `writableDataKinds` (what it can also change). Call this first.

### Logs (`logs`)

| Tool | Notes |
|---|---|
| `search_logs` | default window 1 hour, newest first, `query` is the LogTide query language (for example `error AND service:api`), `limit` 1 to 200 (default 50), `cursor` paging |
| `get_log` | the full record, never shortened |
| `get_log_context` | neighbouring logs, `before` and `after` 0 to 50 (default 10 each) |
| `list_services` | service names that wrote logs in the range (default 1 hour) |
| `top_errors` | most frequent error and critical messages, with counts (default 1 hour) |
| `wait_for_logs` | waits up to `timeoutSeconds` (1 to 30, default 10) for new logs matching `service`, `level` and `q`, and returns at most `limit` (1 to 50, default 20), or `{ logs: [], timedOut: true }`. It returns shortly after the first match (up to half a second more is collected to batch a burst) and only returns logs ingested after the call started |
| `find_correlated_logs` | logs that share an identifier value (request id, user id, trace id) within `windowMinutes` of a reference time |

`level` values: `debug`, `info`, `warn`, `error`, `critical`.

`wait_for_logs` listens for live notifications. When those are not available it polls every two seconds and filters on the log timestamp, so in that mode a log shipped with a timestamp older than the start of the call can be missed.

To keep an agent's context small, list results shorten a message over 2,000 characters (with a marker pointing to `get_log`) and replace metadata over 4,000 characters of JSON with `{ "_truncated": true, "keys": [...] }`.

### Traces (`traces`)

| Tool | Notes |
|---|---|
| `search_traces` | default window 1 hour; filters `service`, `rootService`, `operation` (a span with this operation), `attr` (key:value clauses on span attributes, a bad expression is a tool error with its position), `errorsOnly`, `minDurationMs`, `maxDurationMs`; `sortBy` `start_time` (newest first, default) or `duration` (slowest first); `limit` 1 to 100 (default 20), `offset` 0 to 1000; durations in milliseconds |
| `search_spans` | individual spans, newest first; default window 1 hour, at most 31 days; filters `service`, `operation`, `kind`, `status`, `attr`, `minDurationMs`, `maxDurationMs`; `sortBy` `start_time` or `duration` (slowest first); `limit` 1 to 100 (default 20), `offset` 0 to 1000. Attributes over 2,000 characters are replaced by `{ _truncated: true, keys }`; events and links are left out |
| `aggregate_spans` | spans grouped by up to 2 of `service`, `operation`, `kind`, `status`, `attr:<key>` (spans without the attribute form the `null` group), measured as count, error count and rate, avg, p50, p95, p99 and total in milliseconds; `orderBy`, `limit` 1 to 50 (default 20), the same filters as `search_spans`. At most 7 days with an `attr:` group-by, otherwise 31. Returns `groups`, `totalGroups` (capped at 10,000) and `percentiles` (`exact` or `approximate`). In a project with [trace sampling](trace-sampling.md) counts, error counts, error rates and averages are estimated: the result has `estimated`, and each group has `stored` (the spans behind it) and `estimated`. Percentiles are computed on the stored spans |
| `get_trace` | the trace and its spans, at most 500 spans with attributes over 2,000 characters replaced by their key names (`spanCount` is the total, `spansTruncated` says whether spans were left out). The details of all spans together are limited to 200,000 characters: later spans come with `detailsOmitted: true` and without attributes, events and links, and `spanDetailsOmitted` counts them. With `includeLogs` and the `logs` data kind it also returns the logs carrying the trace id. The result also has a `summary` over all spans of the trace, returned or not (`spansCovered` is their number): self time per service with percent, up to 20 error spans, the 10 spans with the most self time and the critical path (up to 50 spans, by start time) |
| `find_slow_traces` | needs `service` or `operation`; default window 1 hour, at most 31 days; looks at every matching span, also those of services only called by others. Returns `operations` (the 20 with the slowest p95, slowest first, with count, error rate, p50, p95, p99) and `slowestTraces`: up to 5 traces ranked by their slowest matching span, which is in `matchedSpan` (picked from the 100 slowest matching spans), not by the length of the trace. Rows carry `estimated` when their counts come from sampled spans |
| `compare_periods` | operations of two windows with `baseline`, `current`, `absolute` and `percent` for `count`, `errorRate`, `p50Ms` and `p95Ms`; `currentFrom`/`currentTo` default to the last hour, `baselineFrom`/`baselineTo` to the window of the same length that ends 1 ms before it; each window at most 31 days; optional `service` and `operation`; up to 50 rows, the busiest first; `percent` is null without a baseline or when it is 0; only the 200 busiest operations of each window are read, and `truncated` is true when a window reached that number. A row has `estimated: true` when either window counts sampled spans |

A trace or span query that runs past the storage time limit (`ANALYTICS_TIMEOUT_MS`, 30 seconds by default) comes back as a tool error saying "This query took too long. Narrow the time range or remove the group-by."

### Metrics (`metrics`)

| Tool | Notes |
|---|---|
| `list_metrics` | metric names a project received in the range (default 1 hour), with their type; optional `search` |
| `get_metric_labels` | default window 1 hour; label keys of a metric, or the values of one key (`labelKey`) |
| `query_metric` | default window 1 hour; aggregates one metric (`avg`, `sum`, `rate`, ...) into series; the bucket size is chosen automatically, optional `groupBy` (up to 2 keys) and label `filters`. At most 20 series and 300 points per series; `truncated` says when something was cut |
| `metrics_overview` | per service, each metric with its latest, average, minimum and maximum value and point count over the range (default 1 hour) |

### Alerts (`alerts`)

| Tool | Notes |
|---|---|
| `list_alert_rules` | rules of the project plus organization-wide rules of its organization; without `projectId`, every reachable project. Each rule lists its notification `channels` (id, name, type) |
| `get_alert_history` | firings, newest first; `ruleId`, `limit` 1 to 100, `offset` 0 to 1000 |
| `list_notification_channels` | id, name, type and enabled flag of the organization's channels. Nothing from the channel configuration. Available with the `alerts` kind or with write on `security` (`enable_detection_pack` needs channel ids) |
| `create_alert_rule` (write) | log threshold, rate-of-change, metric or span rule in a project, or an organization-wide rule (not a span rule) when `projectId` is omitted |
| `update_alert_rule` (write) | edit a rule, including enabling and disabling it. Disabling a rule resolves its open incident and sends the resolve notifications |
| `snooze_alert_rule` (write) | snooze until a date within 365 days, or `null` to end the snooze |

Creating or updating a metric alert rule needs the `metrics` kind, a span alert rule the `traces` kind, and creating or updating a log based rule needs the `logs` kind, on top of write on `alerts`. Snoozing a rule needs only write on `alerts`. Rules notify through channels only: `channelIds` come from `list_notification_channels`, and each must belong to the rule's organization. Webhook URLs and email recipients cannot be set through MCP.

#### Span alert rules

A span rule (`alertType: "span"`) watches one measure of the spans of one project, so it needs a `projectId` and is never organization-wide. Its definition goes in `spanConfig`, and `update_alert_rule` can change it (the type and the project cannot change):

| Field | Values |
|---|---|
| `measure` | `count`, `throughput` (spans per minute), `errorRate` (percent, 0 to 100), `avgMs`, `p50Ms`, `p95Ms`, `p99Ms` |
| `filters` | optional: `service` (list), `operation` (exact name), `kind` (list), `status` (list), `attr` (the same key:value expression as `search_spans`), `minDurationMs`, `maxDurationMs` |
| `groupBy` | up to 2 of `service`, `operation`, `kind`, `status`, `attr:<key>`; every group is evaluated, notified and resolved on its own, up to 50 groups |
| `condition`, `threshold` | `above` or `below` the threshold, in the unit of the measure |
| `window` | `1m`, `5m`, `15m` or `1h` |
| `forEvaluations` | 1 to 10 checks in a row before the rule fires |
| `severity` | as for metric rules |
| `minSpans` | default 10: a group with fewer stored spans than this has no value for the measures other than `count` and `throughput`, and keeps its state |

The rule is checked every minute over the window that ends one minute in the past, because spans reach LogTide when they end. For `count` and `throughput` no traffic counts as 0, so a `below` rule fires when traffic stops. In a sampled project counts, rates and averages are estimated, while `minSpans` and the percentiles use the stored spans. In `list_alert_rules` a span rule shows `condition.span` (measure, operator, threshold, window, groupBy and minSpans); its filters are not returned. `get_alert_history` reads `value` and `threshold` of a firing from the same rule. The worker evaluates up to `SPAN_ALERT_CONCURRENCY` span rules at the same time (default 3, never more than a quarter of the worker's database pool).

### Security (`security`)

| Tool | Notes |
|---|---|
| `list_incidents`, `get_incident` | incidents with filters (`status`, `severity`, `source`); the detail includes comments, history, linked detections and the stored IP reputation and geolocation data of attacker IPs |
| `list_detections` | Sigma rule matches, newest first (default 24 hours) |
| `security_overview` | the dashboard statistics for 24 hours (default), 7 or 30 days |
| `list_sigma_rules`, `get_sigma_rule` | rules with filters; the detail has the rule YAML and recent matches |
| `list_detection_packs` | packs with their activation state |
| `update_incident` (write) | status, severity, assignee, title, description. An invalid transition returns the service's error |
| `acknowledge_incident` (write) | moves an open incident to investigating |
| `add_incident_comment` (write) | adds a comment |
| `set_sigma_rule_enabled` (write) | enables or disables a rule; enabling honors the active rule limit |
| `enable_detection_pack` (write) | enables a pack for the organization, creating organization-wide rules; honors the active rule limit |

There is no tool to disable a detection pack. Do that from the LogTide UI; disabling turns the rules the pack created off and keeps them with their detection history and exceptions. Running new IP reputation or GeoIP lookups is not exposed: only data already stored on an incident is returned.

### Errors (`errors`)

| Tool | Notes |
|---|---|
| `list_error_groups` | filters `status`, `search`, `service`, `from` and `to`, `sort`; `limit`, `offset`. No default window: groups of any age are listed. When both `from` and `to` are given, `from` must be before `to` and the range must stay within 31 days. Groups without a project are not listed; read one by id with `get_error_group` and full reach |
| `get_error_group` | trend and a small page of recent events with stack frames; raw stack traces are truncated |
| `get_error_group_logs` | the logs of a group |
| `update_error_group` (write) | `resolve`, `reopen`, `ignore` (forever, until a date or until a number of events) or `assign` to a member. There is no merge |

### Monitoring (`monitoring`)

| Tool | Notes |
|---|---|
| `list_monitors`, `get_monitor` | status, recent results, uptime summary and outages |
| `list_status_incidents`, `get_status_incident` | status page incidents with their updates (read only) |
| `list_maintenances` | scheduled maintenances |
| `project_health` | ingestion health of a project: status, last event time, open and recently resolved health issues and 24 hour counters |
| `list_hardware_hosts`, `get_hardware_host` | hosts reported by the hardware agent |
| `set_monitor_enabled` (write) | pause or resume a monitor; pausing resolves the open incident |
| `create_maintenance` (write) | schedule a maintenance; status page subscribers are notified as from the UI. Accepts `autoUpdateStatus` |
| `update_maintenance` (write) | change a maintenance; subscribers are not notified. Accepts `autoUpdateStatus` |

Monitors are returned with the target reduced to scheme, host and port, and without HTTP headers or credentials. Monitors cannot be created or have their target edited through MCP; `set_monitor_enabled` only pauses or resumes one.

### Dashboards (`dashboards`)

| Tool | Notes |
|---|---|
| `list_dashboards`, `get_dashboard` | the definition of a dashboard, without panel data (query logs and metrics directly instead). A panel that reads a project the credential cannot reach comes back as `{ id, type, title, hidden: true }` and `hiddenPanels` counts them. A panel that names no project is hidden unless the credential reaches every project of the organization |
| `list_saved_searches` | saved log searches |
| `create_dashboard` (write) | a dashboard, project-scoped or organization-wide, with optional panels |
| `add_dashboard_panel` (write) | appends a panel, validated like in the dashboard editor. A panel that names no project needs full organization reach |
| `create_saved_search` (write) | a saved log search, within the saved-search limit |

An organization token sees shared dashboards and searches only. A personal token also sees the user's own private ones.

### Sessions (`sessions`)

| Tool | Notes |
|---|---|
| `list_sessions` | default window 24 hours; sessions with filters `hasErrors`, `service`; `limit` 1 to 50, `cursor` paging |
| `get_session_events` | the events of a session, default 100, at most 300, long metadata shortened |
| `web_vitals_summary` | p75, rating and distribution per web vital, and the busiest routes (default 24 hours) |

The session `user` field comes from your own log data and is returned as stored: it is the key used to debug a user's session, and it may contain an email address. Reading sessions is recorded in the audit log like on the REST API (`data.sessions_listed`, `data.session_events_viewed`).

### Members (any credential with a write grant)

`list_members` returns the id, display name and role of the organization's members, so an agent can assign work (`assigneeId`). LogTide account emails are not returned.

## Write access

Write is opt-in, per data kind, chosen when the token is created. The create dialog has Off, Read and Read and write for each kind. A token with any write grant shows a write badge in the token list.

- Project API keys never write.
- A read-only token does not list write tools, and calling one by name fails.
- A write goes through the same checks as the REST API: validation, plan and capability limits, the project and organization ownership checks, and the active rule limits.
- Each write adds an audit log entry with the action the REST route records (for example `rule.created`, `dashboard.updated`, `detectionpack.enabled`) and `via: "mcp"` plus the token id in its metadata. Writes whose REST route has no audit entry get one from the tool.
- Some actions need a person as author, so they need a personal token: `create_dashboard`, `add_dashboard_panel`, `create_saved_search`, `acknowledge_incident` and `add_incident_comment`. An organization token calling them gets a tool error that says so. Other writes work with an organization token and are recorded without a user.
- Actions that are limited to organization owners and admins in the UI keep that rule: `create_maintenance` and `update_maintenance` need an owner or admin (an organization token counts as admin). A personal token acts with the role the user has in that organization right now.
- No tool deletes anything. The write tools never set webhook URLs, email recipients or monitor targets.

## For token creators

A kind you grant gives access to what that kind's tools return for the selected projects, including log lines attached to error groups and detections. Grant only the kinds an agent needs.

## What the endpoint never exposes

- Webhook URLs, channel configuration (URLs, headers, auth, routing keys) and email recipients, in alert rules, Sigma rules and channels. Channels appear by id, name, type and enabled flag only.
- Monitor targets beyond scheme, host and port, and monitor HTTP headers or credentials.
- Email addresses of LogTide accounts (members, assignees, authors, recipients). Assignees and authors appear by display name. Values that come from your own log data, such as the session `user` field, are returned as stored and may contain an email.
- Anything the credential cannot reach: other projects, other organizations, soft-deleted projects.
- Audit log, usage and metering, API keys and access tokens, and organization, member and admin settings.

## Isolation rules

- A credential only sees the projects in its access context. Reads run inside the request context of the organization (and, for logs, traces and metrics, the project), so extension hooks see them as on a REST request.
- Items without a project (organization-wide Sigma rules, detection packs, project-less incidents, detections and error groups, organization-wide dashboards) are readable and writable only with a credential that reaches every non-deleted project of the organization. Exceptions: organization-wide alert rules are listed to any credential with `alerts` that reaches one project of the organization (with redacted values, below); notification channels and `list_members` need only one reachable project; a saved search is visible, and can be created, when every project in its state is reachable.
- Creating an organization-wide alert rule or dashboard needs full organization reach, and so does a dashboard panel that names no project (also on a project dashboard). Every other create takes a project, except `create_saved_search` and `enable_detection_pack`, which take an organization.
- Project-less error groups are not returned by `list_error_groups`; `get_error_group` reads one by id with full reach.
- An incident that groups detections from projects the credential cannot read is returned with `crossProject: true` and without its aggregate fields: detection count, affected services, MITRE fields, IP data, time window, trace id, description and last event time. Changing its title or description needs full reach.
- Alert redaction: the observed value of an organization-wide firing counts logs of every project of the organization. When the credential does not reach all of them, the firing keeps its time and threshold, but `value` is `null` and `valueRedacted` is `true`. A metric alert rule whose query spans several projects is organization-wide in the same way: it needs full reach to be changed, and its values are redacted otherwise.
- Metric alert firings expose only the observed value and the threshold, never labels or group keys.
- Ids that are UUIDs are validated as such; JSON-RPC batch requests (arrays of more than one message) are rejected with `400`.
- A project `full` key follows the same rules as a token that reaches that one project, restricted to `logs`, `traces`, `metrics` and `alerts`.

## Limits

- Write rate limit: 30 write calls per minute per credential, per backend process. An attempt counts when it reaches the command: one refused earlier by permissions or validation is not counted, one refused by the command itself (a plan limit, for example) is. The error is `Write rate limit reached, retry in a minute`.
- `wait_for_logs`: at most 2 waits at the same time per credential.
- Both limits are kept in the memory of each backend process, because the endpoint is stateless and Redis is optional. With several replicas the effective limit is that number times the replicas.
- Output is truncated as described above, lists have a maximum page size, and tools with `from` and `to` cap the range at 31 days.

## Storage engines

The tools call the same query services as the dashboard, so they work on TimescaleDB, ClickHouse and MongoDB alike.
