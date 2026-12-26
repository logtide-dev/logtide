# Changelog

All notable changes to LogTide will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).


## [Unreleased]

### Changed

- The Sigma engine now comes from the public npm package `@logtide/sigma-engine` instead of a copy in this repository. Rules match exactly as before.

### Fixed

- **An unknown address was answered twice when the request had no valid credentials**: the log filled with "Reply was already sent" errors, mostly from bots, and the client got a 404 instead of the 401. No existing route was affected.

## [1.10.1] - 2026-12-26

### Changed

- **The Sigma engine is a package of its own**, `packages/sigma-engine`. Rules match as before.
- **Regular expressions in Sigma rules cost less**: simple ones run in place instead of going through a separate thread. The limits for slow expressions stay the same.
- **12 more SigmaHQ rules can be turned on**: rules that compare two fields (`fieldref`) and rules whose regular expression repeats a group a few times. Copies that were refused are checked again after the upgrade and stay off until you turn them on.

### Fixed

- **Codes with leading zeros in Sigma rules stay text**: `00000429` was read as the number 429, so a rule could miss the code or match longer numbers. Of the SigmaHQ rules this changes "Suspicious Keyboard Layout Load". Rules already imported keep the old reading until they are saved or synchronized again.

## [1.10.0] - 2026-12-23

### Upgrading

Read this part first, then follow `https://logtide.dev/docs/upgrade-1-10/`.

- **Take a backup: without it there is no way back to 1.9.** The database is migrated when the backend starts (migrations 104 to 113), and 1.9 does not start on a migrated database. A 1.9 instance that restarts during a rolling update does not come back up either.
- **Expected downtime**: in our tests, with up to 5 million logs and 3 million detections, the API answered about 30 seconds after the start. With the backup included, nothing could be written for 63 to 92 seconds.
- **Take the new `docker-compose.yml`**: the old file does not pass the new variables. PostgreSQL, Redis, ClickHouse and MongoDB are now published on `127.0.0.1` only; `DATABASE_BIND_ADDRESS=0.0.0.0` opens them again. The `mongodb` profile needs `MONGODB_USERNAME` and `MONGODB_PASSWORD`, or `MONGODB_AUTH=none`. If you created the MongoDB user by hand, enter that user, and its database in `MONGODB_AUTH_SOURCE`: authentication then stays on.
- **With the `logging` profile, replace `fluent-bit.conf`, `parsers.conf` and `map_syslog_level.lua` together** and recreate the `fluent-bit` container. Mixed versions can lose lines or keep Fluent Bit from starting. They need Fluent Bit 5.2, the new default image: if you set `FLUENT_BIT_IMAGE`, change it to 5.2.2.
- **Syslog times without a zone (RFC 3164) follow `TZ`** when `SYSLOG_TZ_OFFSET` is not set, summer time included. If you set `TZ` but your devices send UTC, set `SYSLOG_TZ_OFFSET=0`.
- **Behind a reverse proxy, set `TRUST_PROXY`**: sign-in attempts and other limits now count by client address. Without it everybody shares the address of the proxy.
- **ClickHouse: stay on 24.1**, the version of our compose file. On 26.8 our tests store and read data correctly, but some reads may be slower. If your tables come from before 1.9.2, let LogTide finish moving them on 24.1 before you upgrade ClickHouse.
- **Set `LOGTIDE_ENCRYPTION_KEY`** (`openssl rand -base64 32`) to connect GitHub, Linear, Jira or a private rule repository. Telegram, Pushover, ntfy and Jira Service Management work without it, with their tokens stored in clear. Keep a copy of the key: it cannot be recovered or rotated. A value of the wrong form stops the backend and the worker.
- **Do not create destinations of the new types until every API and worker runs 1.10**: 1.9 does not hide their tokens from members.
- **Senders have to retry a 503**: the API no longer confirms data it could not store, and a full server answers 503 with `Retry-After`. A batch sent again can store some logs twice. With an OpenTelemetry Collector set `send_batch_max_size`: an export too large for the memory of the server is refused and not sent again.
- **Memory**: how much the backend takes in at once follows its memory limit, and the Traefik compose file now gives it 1 GB. Reading rules from git happens in the worker, for which 1.5 GB is enough for any repository within the limits.
- **Saved pipelines start to work on ClickHouse and MongoDB**: try them on real logs first. Pipelines now run before the answer to the sender: in our tests one grok step brought a backend on one core from about 12,000 to 5,000 logs a second, while without pipelines the rate stayed within about 13% of 1.9.3.
- **Sigma rules are checked again**: a rule that LogTide cannot run is switched off, and owners and admins are told which. Rules with `count()` or a time window keep firing on every matching log, as before, and are marked. Rules that may answer differently open no incidents and send nothing for 24 hours.
- **Three rules of the Auth & Security pack go from high to medium** (brute force, privilege escalation, session hijacking), unless you changed them.
- **Email addresses set on a Sigma rule now receive its notices**. They were ignored before, so check old ones. Webhook addresses set on a rule are still not called: the rule page can turn them into a destination.
- **Webhooks and monitors stop following some redirects**: a webhook redirected to another host fails, so enter the final address. A monitor redirected elsewhere no longer sends its own headers there. Going from http to https on the same host still works.
- **Replace credentials that a delivery error may show**: if a webhook had a malformed header, or a password in its address, change that secret.
- **OTLP over gRPC listens on port 4317**. Docker Compose does not publish it; without containers it opens on the host. `OTLP_GRPC_ENABLED=false` turns it off.
- **The worker downloads model prices from models.dev once a day** and sends nothing. `AI_PRICES_DOWNLOAD_ENABLED=false` turns it off.
- **For API clients**:
  - A detection made by a detector or by Wazuh has `sigmaRuleId: null`; `ruleId` and `sourceKind` are always there. `GET /api/v1/siem/detections` reads the last 7 days unless you pass `from`.
  - Sigma rules have a `state` (`draft`, `test`, `production`, `off`). `enabled` is true only in production, and enabling a rule that cannot run answers 409.
  - Ingestion lists invalid logs in `rejected`, with reason `invalid` and a `detail`. Only the first 100 are listed, and `rejectedCount` then has the total.
  - Log searches add `totalAccuracy` (`estimate` or `lowerBound`) when the total is not exact.
  - JSON bodies are limited to 1 MB, with more for ingestion, receivers and dashboards. Extensions that need more declare a `bodyLimit`.
  - `GET /api/v1/webhooks/deliveries` has no headers and payloads. One delivery still has them.
  - Members read only the host of the webhook address of alert rules and Sigma rules.

### Added

#### Logs and pipelines

- **Pipelines run before storage, on every engine**: search, live tail, alerts, Sigma rules and error grouping see the extracted fields on TimescaleDB, ClickHouse and MongoDB. A slow or failing step never costs a log, only its fields.
- **Try a pipeline on real logs**: the pipeline page shows which fields it would add or change on up to 50 recent logs, before you save it.
- **Search with groups, OR and regex**: `(service:api level:error) OR (service:db "timeout")`, `-(...)`, `path:~("^/api/v[0-9]+/")` and `~i("...")`, with the same answers on the three engines. They work in live tail, log alerts, saved views, the API and MCP too, and queries that were valid keep their meaning.
- **Log patterns**: a new view of Logs groups similar messages and shows what is new, gone or more frequent than in another period. It reads up to 20,000 logs, at random when there are more.
- **OTLP over gRPC**: logs, traces and metrics on port 4317, with the keys, limits and quotas of HTTP and optional TLS.
- **Syslog with octet counting (RFC 6587)**: Fluent Bit takes it over TCP on port 601, so messages can hold line breaks. The port is not published until you remove the `#` in front of it in `docker-compose.yml`.

#### Security

- **Rule states**: a Sigma rule is a draft, in test, in production or off. In test it records what it finds, opens no incident and tells nobody. Before production you see how often it fired and how many incidents it would have opened.
- **Sample logs, versions and a longer preview**: keep logs that a rule must or must not match, compare and restore earlier versions, and try a rule on up to 30 days of logs, also before importing it.
- **Rules from your own git repository**: over HTTPS, public or with a token, checked every night and applied at once or after your review. SigmaHQ now comes from its release packages with the same review.
- **Log sources and readiness**: tell LogTide what each service sends, and public rules find their logs. Every rule says whether it can match your logs, and which fields are missing.
- **Incidents by attacker**: detections about one address, user or host go into one incident instead of one for each match. A rule that fires from many addresses makes one campaign, and incidents can be merged and split.
- **Detectors**: impossible travel between two sign-ins, and services that write far more than usual or go quiet. You create them, try them on past logs and start them in test.
- **Risk score of addresses, hosts and users**: weak signals add up over days and can open an incident, with every point explained. It is off at first. Users have a switch of their own that only an owner can turn on, and only owners and admins see their scores and the names behind them.
- **ATT&CK coverage**: which techniques your rules can find in the logs you send, what to do next, SigmaHQ rules for each technique, and an export for ATT&CK Navigator.
- **Compliance evidence**: what your rules found for NIS2, ISO 27001, GDPR, SOC 2 and PCI DSS, to print or export. It helps to collect evidence and is not a certification.
- **Case fields**: priority, TLP label and case reference on incidents, with filters, bulk actions and CSV export. For a TLP:RED incident, notifications and exports leave out the details.
- **A page for all detections and one for all exceptions**: exceptions also take address ranges and entities, can expire, and show how much they held back.
- **Wazuh, Grafana and Alertmanager receivers**: Wazuh 4 alerts arrive as logs and detections, and alerts of Grafana and Alertmanager can open and close incidents.
- **osquery**: ready configuration for osquery, Fluent Bit and a pipeline, in `integrations/osquery`.

#### Errors, AI and uptime

- **Issues from errors**: create a GitHub, Linear or Jira Cloud issue from an error group, or link one, and see whether it is open. You see and edit the text before it is sent.
- **Cost of AI conversations**: per conversation and per turn, from the token counts and the price of the model on that day, with your own prices when you need them. A cost that is not complete says so.
- **Find and export conversations**: search the first message, filter by service, model and errors, copy or export one.
- **Domain expiry monitors**: a warning before a domain registration expires, from RDAP or WHOIS. For extensions that publish no date you type it.

#### Notifications

- **Telegram, Pushover, ntfy and Jira Service Management** as destinations.
- **A live bell and a page of all notifications**, with filters and actions on several at once.
- **See what happened to a message**: destinations show where they are used, the last delivery and the last error. The delivery log has the details of each attempt and can send a message again.
- **Email status** in System health, with a test email.

#### Interface

- **A new security menu**: Overview, Detections, Entities, Rules, Reports and Setup. Old links still work.
- **One look for every list**: the same frame, filters and row menu, rows that open on click, and no sideways scroll on small screens.
- **Your time zone**: zone, clock and theme follow the account, and daily charts and email digests use the days of a time zone. A chart that can only use UTC days says so.
- **More keyboard shortcuts**: every page of the menu has a key sequence, and tabs and lists work with the keyboard on more pages. `?` lists them.
- **MCP tools for the new features**: log patterns, detectors, entities and scores, exceptions, ATT&CK coverage, compliance and issues. With write access an assistant can add an exception, answer a question of a detector and create or link an issue; exceptions and new issues are shown first and need a confirmation.
- **Smaller additions**: traces filter by a service they touch and live tail follows the filters; Web Vitals group routes by template; API keys and receivers can be edited; the setup guide can be skipped and sends a test log.

### Changed

- **Data is confirmed only once it is stored** (or handed to the async buffer): a failed write answers 503 with `Retry-After`, and a batch stored in part names the logs that are not.
- **Large requests share the server**: one request takes at most 100,000 logs. When the memory for request bodies is full, a request waits up to 5 seconds and then gets 503 with `Retry-After`; a body the server could never hold gets 413.
- **Size limits**: at most 50 steps in a pipeline (a longer one runs its first 50), 100 panels in a dashboard, 50 email recipients and 100 destinations on a rule. The correlation API returns at most 1,000 events over 7 days. Dashboards over the limit still open and can be saved if they do not grow.
- **Dashboard panels load a few at a time**: 5 per request and 8 per organization.
- **Security notices are fewer**: a new incident is announced once and its updates are collected. The time between two notices of a rule, 5 minutes, can be changed for each rule.
- **"Identifier extraction" is now "Identifiers"**, and notification channels are called destinations everywhere.

### Fixed

- **Logs, spans and metrics confirmed but not stored when the database failed**: in our outage tests on the three engines, 1.10 lost nothing it had confirmed.
- **Alerts lost or never evaluated**: the notice is saved with the decision and offered again if the queue or the worker stops in between. Metric and span rules evaluate every minute once, a rule that cannot be checked says so, and organizations take turns, so slow rules of one do not hold up the others.
- **Redis or PostgreSQL going away**: requests, rate limits and caches go on without Redis, and the job queue without Redis starts again by itself after a database outage. A lost database connection no longer ends the process, and Docker checks that the worker is alive.
- **Syslog in RFC 5424 and in the forward format of rsyslog was read wrong** (host, time and text), and some RFC 3164 lines lost part of their text. A line that matches no format now arrives whole.
- **An empty line after several syslog messages over TCP made thousands of copies**, a defect of Fluent Bit 4.2: 20 messages became 21,165. The bundled image is now 5.2.2.
- **Fluent Bit gave up on logs after less than a minute** while LogTide did not answer. It now keeps them in memory and tries for about eight minutes.
- **Sigma rules that did not follow the specification**: lists of maps, `null`, wildcards, upper and lower case and IPv6 are read as Sigma defines them. Your own rules that relied on the old reading are rewritten to fire as before.
- **Logs with `null` in an optional field were refused**, which stopped most logs of the Kotlin and Java SDK up to 0.10. They now arrive without changing the SDK; what was refused before is not recovered.
- **Hardware health**: a failed power supply is no longer hidden by one with the same name, a sensor no longer appears twice with two temperatures, and findings name the sensor.
- **OTLP over HTTP answers protobuf requests in protobuf**.
- **ClickHouse 26.8 stored every new row in the year 9999**, because it reads our times in another unit. The bundled version, 24.1, was not affected, nor were 24.8 to 26.3. Rows already stored that way are not repaired.
- **Traces longer than 49.7 days on ClickHouse** showed a wrong duration.
- **Sessions show their true totals and duration**, not those of the events loaded so far.
- **"Customize" on a dashboard made a new copy each time**: it now opens the one you have.

### Security

- **Masking covers extracted fields, identifiers and the host name of a log**. Identifiers stored before the upgrade are not changed.
- **Stored tokens can be encrypted** with `LOGTIDE_ENCRYPTION_KEY`: those of the new destinations, issue trackers and rule repositories.
- **Failed sign-ins slow down the next ones**: after five from one address for one account that address waits, up to 15 minutes. After twenty, the owner of the account is told.
- **Request limits count a key or a session only once it is verified**, and the client address otherwise.
- **Live streams end when their reader loses access**, hold a bounded amount for slow readers, and are at most 20 for each person.
- **Expressions, documents and answers from other servers are bounded**: regular expressions written by users have a time limit, YAML and JSON a size limit, and so has what webhooks, monitors and identity providers answer.
- **Credentials stay with their address**: headers and bodies are not sent on when a webhook or a monitor is redirected to another host.
- **Secrets stay out of logs**: the request log, the delivery log and LogTide's own frontend monitoring hold no tokens or query strings.
- **An external sign-in completes by itself only in the tab that started it**; otherwise you confirm the account.
- **CSV exports write text that starts like a formula as text**.
- **Incidents opened by the score of a person** show members neither the account nor the detections, in the interface, exports, live updates and MCP.
- **Recent searches are kept per account** and removed at sign-out.

## [1.9.3] - 2026-12-21

### Added

- **Several projects at once on every page**: Traces (list, Operations, service map, Analyze, live tail), AI conversations, Sessions, Web Vitals and Uptime now take the same multi-project selection as Logs and Metrics; no selection means every project. Services with the same name in different projects are shown as one, and the service map draws calls between the selected projects. A conversation is one across projects, with the project of each turn; sessions show their project. Uptime lists monitors, status updates and maintenance windows of all the selected projects; a new one is created in one project, and the status page settings stay per project. The API routes behind these pages accept a comma-separated `projectId` list (up to 500); a single id works as before.
- **One refresh control on every page**: every page that shows data has the same split button next to the project and time pickers. Clicking it (or pressing R) refreshes, and its menu turns on automatic refresh every 10 seconds to 15 minutes, shows the time of the last refresh, and remembers the choice per page in the browser. Pages that refreshed on their own (metrics, hardware, host pages, admin pages) keep their interval as the default and can now be turned off; automatic refresh pauses while the tab is hidden, during live tail and while editing a dashboard. Pages that had no refresh button (dashboards, service map, metric catalog, alerts, trace, session, error, incident and rule details) now have one.
- **Host and service pages read the selected projects**: their Logs and Traces tabs follow the project selection instead of the projects that report metrics.

### Changed

- **Deleting your account is blocked while you own organizations with other members**: the security page lists the organizations you own with their members and links to the ownership transfer. Organizations with no other members are deleted with the account, as before. Accounts that sign in with single sign-on can now delete themselves by typing their email, within 15 minutes of signing in (otherwise the page asks to sign in again).
- **Maintenance windows start and end on their own** whether or not they pause checks ("Pause monitor checks"), and a window for some components pauses only the monitors of those components instead of the whole project. When the last of those monitors is deleted, the window stops pausing checks instead of pausing the whole project.
- **A monitor can be kept off the public status page** ("Show on page" in the components editor, migration 103) while it keeps being checked.
- **Pipelines on ClickHouse and MongoDB**: the pipelines pages now say pipelines are not applied yet on these engines, and the pipeline job is no longer queued there. The pages also say that fields are added shortly after a log is stored, so Sigma rules and alerts do not see them yet.
- **Operations tab lists up to 200 operations** and says when the list is the top 200 by request count.

### Fixed

- **The status page said "All systems operational" over an open incident or a running maintenance**: the banner now shows the incident or the maintenance, says "No status information yet" with no components, counts a component as down only once its monitor reaches the failure threshold, and no longer shows a certificate in its warning window as down. Finished maintenances are no longer listed.
- **A password-protected status page could be saved without a password**, locking everyone out. A password is now required (at least 8 characters), the page says whether one is set, and switching to Public asks first.
- **Pausing a monitor that was down sent a "recovered" notification**: it now closes the incident without notifying, after a warning.
- **Heartbeat monitors**: the page explains that the call needs a project API key in the `X-API-Key` header, with an example; an unknown or paused monitor answers 404 instead of 500 and a malformed id 400.
- **An invited person who signed in with single sign-on ended up in a new organization** instead of the one that invited them.
- **Importing a pipeline from YAML could lose the existing pipeline**: the steps are validated first and the swap happens in one transaction; the project chosen in the form is now used, and a project of another organization is refused.
- **MITRE heatmap showed the first 10 techniques alphabetically**: it now shows the 10 most frequent.
- **Resyncing Sigma rules through the API with automatic alert rules added a duplicate alert rule** at every new upstream commit and reset its recipients.
- **Trace live tail stopped for good after a network drop**: it now reconnects with a new ticket and shows "Disconnected, retrying" meanwhile.
- **Creating or importing a dashboard failed silently**: the error is shown in the dialog, which stays open.
- **Unsaved dashboard edits and project name changes were lost without warning** when leaving the page.
- **Menu and select options showed the arrow cursor** instead of the pointer.

### Security

- **Members can no longer change what admins configure**: deleting, renaming or restoring a project, API keys, receivers, alert rules (including snooze), Sigma rules and their exceptions, detection packs and monitors now need the owner or admin role, on the API and in MCP with a personal token. Members still read everything and work on incidents, error groups, saved searches and dashboards; the buttons they cannot use are hidden, and the roles table in Members says what each role can do.
- **Monitor header values are hidden**: members see every HTTP header value of a monitor as `********`, admins see secret-looking ones (authorization, token, key, secret, password, cookie, session) masked too. Saving the form with a masked value keeps the stored one; changing the target URL (host or path) or the body check asks to type the secret again.
- **Changing the account email needs the current password**, and changing the password signs out your other sessions. Accounts that sign in with single sign-on take their email from the identity provider.
- **Email links opened by mail scanners**: unsubscribe and email verification links no longer act when the page opens; they wait for a click. An expired verification link offers to send a new one.
- **Sigma rule changes went through after a refusal**: bulk actions, rule exceptions, rule validation and preview answered 403 to a user who was not a member of the organization but still carried out the request. They now stop at the refusal. A user had to be signed in and know the organization and rule ids.


## [1.9.2] - 2026-12-20

### Added

- **Ingestion page for instance admins**: `/dashboard/admin/ingestion` shows what the whole instance receives in the last hour, 24 hours, 7 or 30 days: logs, spans and metric datapoints with their rate and size, the change from the previous period, the volume over time, the top organizations and projects with the time of their last data, and the problems met (rejected or sampled out records, timestamps out of range, revoked keys) with the projects they come from.
- **Numeric comparisons in searches**: `key:>N`, `key:>=N`, `key:<N` and `key:<=N` compare numbers in logs, traces, Analyze, alerts, saved views and MCP, for example `http.response.status_code:>=500`; two on one key make a range (`status:>=500 status:<600`). Numbers stored as text count, anything else never matches. On the trace list `duration:>500ms` compares the duration of the trace and `spans:>3` its number of spans; in Analyze and span alerts `duration` is that of the span. Units (ns, us, ms, s, m, h) work on `duration` only. The metadata filters of alert rules have the four comparisons too. Until now `spans:>3` looked for the text ">3"; write `key:">3"` for that.

### Changed

- **Short time ranges of spans on ClickHouse no longer read the whole day**: the spans table is now sorted by project, hour and trace instead of project and trace. In a test with 20 million spans, reading one hour read 74,000 rows instead of 1.5 million. Existing tables are moved once, in the background after the upgrade, while reads, writes and deletes go on; in our test 31 million spans over 91 days took about 4 minutes. The move needs free disk space of about twice the spans table. If the disk fills up, or the move makes no progress for 6 hours, the copy is removed and the move is tried again a day later, with a warning in the logs. At the switch the newest spans can be missing from reads for a second or two, and deletes and retention on spans are refused for a few seconds and run again at their next pass. An interrupted move continues by itself, also after a crash of ClickHouse. Tables changed by hand, or written under another server time zone, are not moved, and the logs say why. `CLICKHOUSE_DAILY_PARTITIONS=false` keeps the current layout and finishes or removes a move that had started. Do not roll back to 1.9.1 while `spans_move_*` tables exist: span inserts would eventually be refused with "Too many parts". If it happened, start 1.9.2 once and it finishes the move; if that is not possible, run `ALTER TABLE spans RESET SETTING max_bytes_to_merge_at_max_space_in_pool, max_bytes_to_merge_at_min_space_in_pool` and keep the `spans_move_*` tables, which hold the newest spans.
- **Admin overview counts spans and metrics too**: the Ingestion card and the top organizations and projects looked at logs only. They now show the data received in the last 24 hours across logs, spans and metrics.
- **The volume chart of the trace list follows every filter**: status, duration and attributes too, so its bars count the traces of the list below. The latency chart still shows every duration of the service and range.
- **Operations, Service map and Analyze are pages of their own**: they live at `/dashboard/traces/operations`, `/dashboard/traces/service-map` and `/dashboard/traces/analyze` instead of `/dashboard/traces?tab=...`. Going from one to another keeps the filters and the range, the browser's Back returns to the previous view, "Back to traces" returns to the view you came from, and old links (bookmarks, sent alerts) go to the new page.

### Fixed

- **Platform activity in the admin overview missing spans and metrics** (ClickHouse and MongoDB): spans were read from one project only and metrics were always zero.
- **Refresh icons turning off centre**: on the buttons with a label (admin pages, Errors, Security) the icon swung around a point beside it while loading. It now turns on its own centre everywhere.
- **A trace sent to several projects showed only one part**: the trace page now reads the spans, summary and logs of the trace from every project of the organization you can see. Each project's part of the waterfall is labeled with its project, and spans whose parent is in a sibling project no longer show "parent missing". API keys still read only their own project.
- **Request and response bodies that were not valid JSON were fully redacted**: a body cut at a size limit, or plain text, now keeps its text. Sensitive field names found in it (`"password": ...`, `token=...`) and the organization's content rules are masked. The body is redacted whole only if masking fails.
- **Spans and Span errors were always zero in Activity overview on ClickHouse and MongoDB**: they are now counted per bucket on every storage engine.
- **Spans shorter than a millisecond read as 0 ms**: OTLP spans now keep their duration in microseconds (migration 102 on TimescaleDB, a new column added at startup on ClickHouse, a field on MongoDB), and the trace view shows durations like `0.41ms`. Spans stored before keep their whole milliseconds.
- **The same span could appear several times in a trace**: a span id stored more than once (a retried export, a crawler that reuses ids) now shows once, the copy stored last, on every storage engine.
- **A client clock that is off stretched the trace**: the trace view corrects clock skew between services at display time. Spans are moved into their parent, the duration comes from the adjusted times, and the raw times stay in the span details.
- **AI conversation messages showed raw markdown**: user and assistant messages render as sanitized markdown.
- **`/dashboard/traces/<not an id>` showed the generic error page**: it now shows "Trace not found".
- **A trace link with `?project=` from another organization kept the previous organization in the header**: the page switches to the project's organization first.
- **The same error from one service split into several error groups** across builds or browser vs server: source-mapped file and function are used for the fingerprint, and for plain JavaScript frames the origin, query string and bundle content hashes are ignored. New events of groups created before this change still go to the existing group.
- **The standard `POST /api/v1/ingest` body dropped the top-level `hostname`** that the SDKs send: it was stripped by validation, so only `metadata.hostname` reached storage. It is now stored as `metadata.hostname` (max 255 characters), and an explicit `metadata.hostname` still wins.
- **An error page stayed on screen after leaving the page that failed**: once a page showed "This page failed to load", every page opened after it showed the same error until Retry or a reload. Opening another page now clears it.
- **Deletes on compressed data could still leave rows behind on a tuned server** (TimescaleDB before 2.29.2): with `enable_seqscan` and `enable_indexscan` off in PostgreSQL, retention and purges sometimes missed the compressed rows. These statements now turn on the scans they need.
- **Log count and volume chart too low for a moment** (TimescaleDB): a read during the refresh that runs every minute could miss the logs being refreshed, for example 32 instead of 348. They are now always counted.
- **LogTide did not start on ClickHouse 25.8**: the startup check did not recognise the new wording of a missing table. The bundled version stays 24.1; on 25.8 some trace and span reads do not use their fast path yet.

### Security

- **Dependency updates**: protobufjs 7.6.6 (malformed protobuf input, used when decoding OTLP), Vite 6.4.6 (its development server, not used by the production images) and semver 7.8.6.


## [1.9.1] - 2026-12-18

### Fixed

- **Conversations link in the sidebar did nothing from the trace list**: inside the traces page the sidebar rewrites the links of its views to keep the filters, and it rewrote Conversations (a page of its own) to the trace list too. It now opens the conversations page from everywhere.
- **Metrics overview missing the start of the range** (TimescaleDB and ClickHouse): the overview read hourly totals and left out the hour the range starts in, so in the first minutes of every hour the overview of the last hour was empty and later it missed up to an hour of points. That hour now counts whole. The MCP tool `metrics_overview` reads the same overview.


## [1.9.0] - 2026-12-18

### Added

- **Rebuilt trace explorer**: `/dashboard/traces` now has a facet rail with counts (status, root service, root operation) that filters the list on click and can exclude a service, a volume chart and a compact latency chart where dragging a range sets the time window or the duration filter, and a dense table with one row per trace, duration bars and HTTP method badges. On a phone the filters open in a sheet and the charts sit behind a Charts toggle.
- **Trace peek sheet**: clicking a trace row opens it in a side sheet with the full trace view (waterfall, flame graph, stats and the span panel) without leaving the list. `J` and `K` step to the next and previous trace, across page edges too, Escape closes the span panel first and then the sheet, and `?peek=` in the URL reopens the same trace after a reload or when a link is shared.
- **Saved trace views**: the Saved views menu on the traces page saves the filters, sort, view and time range under a name, private or shared with the organization, and reopens, renames, updates or deletes them. An open view shows "Edited" once the page differs from it.
- **Operations view with click-through**: the Operations view is a dense table with service, operation, requests, throughput, error rate and p50, p95 and p99 (throughput under 0.05 per minute shows as "<0.1/min"). Clicking an operation goes to the trace list filtered by that operation and sorted by duration, and clears the service filter. On the service map, "View operations" opens this view for the selected service.
- **Trace list shortcuts**: `/` focuses the attribute filter, `j` and `k` or the up and down arrow keys (while a row has focus) move through the rows, `enter` peeks at the focused trace (a focused button or link keeps its own Enter), `o` opens it on its own page, `f` shows or hides the filters, `e` shows errors only and `r` refreshes. They are listed in the global shortcuts help.
- **Trace facets and volume endpoints**: `GET /api/v1/traces/facets` returns the counts of status, root services and root operations for the current filters, and `GET /api/v1/traces/volume` returns the number of traces and errors per time bucket, zero filled. Both take the same filters as the trace list. The reservoir has matching `getTraceFacets` and `getTraceVolume` methods on TimescaleDB, ClickHouse and MongoDB; on ClickHouse the three facets are read from `traces` in one query.
- **New trace detail page**: the page is rebuilt around a header with badges for the kind of trace (HTTP, database, messaging, Gen AI and so on), the exact percentile rank of the duration among the same operation over the hour before the trace, such as "p93 of 1,240 in the last hour" (marked as slow from p95, shown when that hour holds at least 10 spans of it, the trace itself is not counted), span, service and error counts, and a service strip that shows where the time went and filters by service on click. A toolbar switches between three views (Waterfall, Flame graph and Stats), searches inside the trace (span names, services and attributes, with a match counter), highlights the critical path, jumps to the next error and fits the view, shows only errors and expands or collapses everything in the waterfall, and docks the span panel on the right or at the bottom.
- **Zoom and minimap on traces**: a minimap above the waterfall shows the whole trace and the visible window. Drag on the timeline to zoom to a range, double click a span to zoom to it, or use Ctrl+wheel. The waterfall only renders the rows in view, so traces with thousands of spans stay smooth.
- **Self time, events and merged spans in the waterfall**: each span shows its self time (its duration minus its children), span events are drawn as markers on the bar, and long runs of repeated sibling spans (five or more with the same service and operation) are merged into one row that expands on click.
- **Flame graph and Stats views for a trace**: the flame graph colors blocks by service, status or kind and zooms with the same gestures as the waterfall; blocks under 2 px wide are skipped. The Stats view groups spans by service, operation, kind or status with count, errors, total time, self time and the time each group spends on the critical path.
- **Span panel with Details, Events, Links and Logs tabs**: Details has the span attributes, resource, instrumentation scope, identifiers and a Gen AI section (provider, operation, request and response model, input and output tokens, finish reason) when the span carries `gen_ai.*` attributes, plus an exception callout. Events lists span events with their attributes, Links lists linked traces and spans with a jump to each, and Logs shows the logs correlated with the span. Up to three attributes can be pinned as columns next to the waterfall.
- **Instrumentation scope on spans**: the name and version of the instrumentation library that produced a span are now stored (migration 087, on TimescaleDB, ClickHouse and MongoDB) and shown in the span panel. Spans stored before this release have no scope.
- **Service colors on traces**: services in the trace service strip, waterfall and flame graph use a new set of eight distinguishable colors that work in light and dark themes.
- **Shareable trace links and shortcuts**: `?span=` selects a span and `?view=` picks the view, so a copied link reopens on the same span and view. The trace page has keyboard shortcuts (search, next error, fit and more), listed in the global shortcuts help.
- **Back button on the trace page**: the trace header starts with a back button that returns to the traces list with the filters you came from, or to the traces of the project when the page was opened from a direct link.
- **Brand icons in span badges**: database, messaging and Gen AI spans show the logo of well-known systems (PostgreSQL, MySQL, MongoDB, Redis, Kafka, RabbitMQ, Anthropic, Ollama and more) instead of the system name, in the waterfall and in the span panel. Systems without a logo keep the text badge.
- **Analyze view of traces**: groups spans by service, operation, kind, status or any span attribute (up to two fields, picked from the keys found in the range or typed), and shows the result as a table (count, error rate, average, p50, p95 and p99 per group, with a bar on the chosen measure) or as a time series of the top groups (up to 8, click a legend entry to isolate one). Each group row can filter to the group, exclude it (attribute groups only) or open its spans. A group by an attribute reads at most 7 days, any other view at most 31 days; a longer range shows a message with a button that narrows it. Clicking a status group opens exactly that status; spans sent without a status count as UNSET. An action the filters cannot express exactly (for example excluding a pair of attribute values) is disabled and says why. Spans without the attribute form a "(not set)" group. When more than 10,000 groups exist the table says "at least 10,000". On ClickHouse (for groups of more than 8,192 spans) and on MongoDB the percentiles are approximate, and the table headers and the chart say so. The filters, duration filters and time range are shared with the trace list, and the state lives in the URL (`gb`, `viz`, `measure`, `spanStatus`) so a link reopens the same analysis. Saved views do not store an analysis. In this view the `service` and `operation` filters mean the span, not the root.
- **Span duration heatmap**: the Analyze view can draw span durations over time as a heatmap (log scaled colors, an Errors toggle for the error spans). Dragging a rectangle sets the time range to the selected columns and the duration filter to the selected rows and opens the matching spans, which can be sorted by start or duration.
- **Span list and peek on a span**: "View spans" on a group (or the spans panel of the view) lists the matching spans, 50 per page, with service, operation, duration and status. Clicking a span opens the peek sheet on its trace with that span selected (`?peek=` plus `?span=`), and `J` and `K` step through the listed spans.
- **Exact percentile of a span**: the trace header and the span panel show where a duration sits among the same service and operation over the hour before the trace ("p93 of 1,240 in the last hour"), computed from exact counts instead of precomputed bands.
- **Compare two traces**: a compare page (`/dashboard/traces/compare?a=&b=&project=`) lines the two traces up span by span, with duration deltas (B minus A), a service summary, repeated siblings merged into groups and a "Changed only" filter (a row is changed at 10 percent or 1 ms). It opens from the Compare button in a trace header (choose among the recent traces of the same root service and operation, or paste a trace id) and from the trace list: press `x` or tick the checkbox on two rows and use Compare in the bar at the bottom. Both traces must belong to the same project; a trace of another project reads as not found.
- **Span search endpoints**: `GET /api/v1/spans` lists spans, `GET /api/v1/spans/aggregate` groups them (up to 2 dimensions, `service`, `operation`, `kind`, `status` or `attr:<key>`, with count, errors, error rate, average, p50, p95, p99 and the percentile mode), `GET /api/v1/spans/heatmap` returns the duration buckets over time, `GET /api/v1/spans/attribute-keys` returns the attribute keys seen in the range and `GET /api/v1/spans/rank` returns the counts below and equal to a duration for a service and operation. They take `from` and `to` (at most 31 days), one project, and the same filters as the trace list plus span `kind`, `status` and duration bounds. The reservoir has matching methods on TimescaleDB, ClickHouse and MongoDB.
- **MCP span tools**: new tools `search_spans`, `aggregate_spans`, `find_slow_traces` (the slowest operations by p95 and the longest traces for a service or operation, rare operations and services only called by others included) and `compare_periods` (operations of two windows side by side, with a `truncated` flag when a window has more than it can list). `search_traces` also takes `attr`, `rootService`, `errorsOnly`, `minDurationMs`, `maxDurationMs` and `sortBy`, and `get_trace` returns a `summary` with the self time per service, the error spans, the spans with the most self time and the critical path, computed on all loaded spans of the trace. See `https://logtide.dev/docs/mcp/`.
- **Span duration filters**: the span queries take a minimum and maximum duration, in the Analyze view, the REST routes and the MCP tools.
- **Query time limits on traces**: a trace or span analytics query that runs past `ANALYTICS_TIMEOUT_MS` answers `504` with "This query took too long. Narrow the time range or remove the group-by." on the trace and span routes, and the Analyze view shows that message with a retry button. MCP tools return it as a tool error.
- **Span alerts**: alert on the spans of one project. A rule watches one measure (span count, throughput in spans per minute, error rate in percent, average, p50, p95 or p99 duration) with the Analyze filters (services, operation, span kinds, statuses, attributes, duration bounds) and up to two group-by dimensions, over a window of 1, 5, 15 or 60 minutes, for 1 to 10 checks in a row, with a severity and a minimum number of stored spans (default 10). "Create alert" is on the Analyze view (it carries the filters, group-by and measure of the view), on every row of the Operations view and in the trace header, and the dialog says what it could not carry over (for example that the rule watches a sliding window and not the selected range). The dialog draws a preview: the measure over the last 24 hours (6 hours for 1 minute windows), the threshold, the top 5 groups and how often the rule would have fired. Rules are listed in Alerts with a Span badge and a summary, can be edited, duplicated, snoozed and disabled like the other rules, and show the last failed check when a query could not run. API: `POST /api/v1/alerts` with `alertType: "span"` and `spanConfig`, and `POST /api/v1/alerts/span-preview` (migration 090).
- **Span alert evaluation**: the worker checks every span rule once a minute over the window that ends one minute in the past, because spans are stored when they end. Every group (up to 50 per rule) has its own state, so firing, re-notify, snooze, resolve and incidents work as for metric alerts. Too few stored spans keep the state of a group. For span count and throughput no traffic counts as 0, so a "below" rule fires when traffic stops and an "above" rule resolves; a group that is gone pages once and is closed as "no data" after a day without spans, and a group that just appeared is not judged on its first, partial window. A span belongs to the window it starts in: one longer than the window plus a minute is never seen, so long operations need a longer window. A query that takes too long is shown on the rule and does not change its state. Span rules are checked in their own pass, with their own timer, so a slow query does not delay log and metric alerts. Organizations share the evaluation slots, and a rule that keeps timing out is checked less often, waiting up to 15 minutes, and says so (migration 092). Rules of a paused organization are not evaluated, and after it resumes a "below" rule on count or throughput waits for one full window. When upgrading, replace all workers before creating span alerts: an older worker can resolve a firing one. `SPAN_ALERT_CONCURRENCY` (default 3, 1 to 16, never more than a quarter of the worker's database pool) sets how many rules are evaluated at the same time.
- **Span alert notifications**: email, webhook, Slack, Discord, Teams, PagerDuty and in-app notifications say the measure, the value, the threshold and the group, and link to the Analyze view on the evaluated window, and mark a value estimated from sampled spans. Webhooks send `alert_type: "span"` and a `metric.span` object (see `https://logtide.dev/docs/webhooks/`). The history shows the value and a link to Analyze.
- **Span alerts in MCP**: `create_alert_rule` and `update_alert_rule` take `alertType: "span"` and `spanConfig` (needs the `traces` data kind and a project), `list_alert_rules` shows the condition of a span rule and `get_alert_history` its values. See `https://logtide.dev/docs/mcp/`.
- **Trace sampling per project**: owners and admins can keep only a share of a project's traces, from 0.1 to 100 percent (default 100), in the new Sampling section of the project settings (`GET` and `PUT /api/v1/projects/:id/trace-sampling`, migration 091, audited). Whole traces are kept or dropped at ingest, decided by the random part of the trace id, so every request of one trace gets the same answer. Errors get no special treatment: an error trace is dropped like any other (to keep every error, sample in the OpenTelemetry Collector and leave this at 100). Dropped spans are accepted, not reported as rejected, and do not count towards quotas or usage, which count stored spans. The settings show the expected volume and the spans sampled out in the last 24 hours. With several backend processes a change reaches all of them within 10 seconds. A project that has stored traces before is not reported as silent when all its traces are sampled out, and when PostgreSQL does not answer, ingestion uses the last known rate instead of failing. See `https://logtide.dev/docs/trace-sampling/`.
- **Upstream sampling is counted**: when an OpenTelemetry SDK or collector sends its sampling threshold in `tracestate` (`ot=th:...`), each span counts for the spans it stands for. A malformed `tracestate` is ignored.
- **Estimated counts are marked**: in a sampled project the Analyze and Operations views, the latency histogram, the duration heatmap, the service map, the dashboard trace panels, the trace tabs of metrics sources and the alert history mark counts and error rates as estimated (`~`, with a hint that says how many spans are stored), and groups with few stored spans say so. The API says it in `estimated` on span aggregates, the heatmap, operations, the latency histogram and the service map; dashboard trace panels, metrics sources, digests and the MCP trace tools carry it too. The trace list, its facets, volume and stats, and the span list show stored spans, and the hourly and daily span rollups are not scaled. Percentiles are always computed on stored spans.
- **Span sample weight**: each stored span keeps how many spans it stands for (migration 089; ClickHouse adds the column on start, existing spans count as one). Counts, error counts, error rates, averages and sums in span analytics, operations, the latency histogram, span time series, service health and the service map use it.
- **Trace views in the sidebar**: Traces opens into Trace list, Operations, Service map, Analyze and Conversations in the sidebar, like Metrics. Going from one view to the other keeps the project, the time range and the filters.
- **AI conversations**: `/dashboard/traces/conversations` lists the conversations of your assistants (spans with the same `gen_ai.conversation.id`) with turns, model calls, tokens, errors and last activity, and opens one turn by turn: what was asked, the tools that ran, the answer, the time, the tokens and what failed. Each trace is one turn, and the trace page says which one it is ("Turn 3 of 8") with links to the turns around it. API: `GET /api/v1/spans/conversations` and `GET /api/v1/spans/conversations/turns`, and the MCP tool `get_conversation`.
- **Conversation and Raw tabs in the span panel**: a model call that records its messages shows them as a chat (system instructions, user, assistant, tool calls and results), read from the OpenTelemetry, OpenLLMetry, OpenInference and Vercel AI SDK attributes. Raw shows the whole span as JSON, to copy or download. The panel reaches the bottom of the window however few spans the trace has, and can be made wider by dragging its edge.
- **New service map**: services are cards laid out from left to right, callers first, with their health, calls, error rate and p95. Pointing at a service lights up its calls with their counts, and the map can be zoomed and exported as a PNG.
- **Keyboard shortcuts on every page**: the same key does the same job everywhere it exists: `/` searches, `r` refreshes, `c` creates, `t` and `p` open the time range and the project, `j` and `k` move through the rows of a list, `enter` opens one, `x` selects it, `1` to `9` switch tabs, `u` goes up a level and Ctrl or Cmd with `s` saves. The keys show on the controls and above the lists, `?` lists the ones of the page first, and the ones without Ctrl or Cmd can be turned off there. Nothing that deletes or resolves has a key.
- **Trace export, alert and link from the list**: the More menu of the trace list copies the link, creates an alert from the filters and exports every matching trace (up to 10,000, JSON or CSV) with the same dialog as Logs. The export used to hold only the rows of the page.
- **Query help on traces**: a help button next to the attribute filter shows what can be written there.
- **More brand icons**: OpenAI, AWS, DynamoDB, SQS, Azure, SQL Server, Oracle, Memcached and 35 more. A system without a logo gets a database or queue glyph next to its name.
- **Faster trace reads on ClickHouse**: the trace list, facets, volume and stats read only the hours they are asked for, from tables kept by materialized views. With 40 million traces in a project the list of the last hour went from more than 10 seconds to under half a second. They fill from the upgrade on: the last 24 hours are fast after a day, the last 7 days after a week, and ranges over half of the stored history or more still read the whole table. They need about 1.4 times the disk of the `traces` table. Upgrade the backend and the worker together; `CLICKHOUSE_TRACES_BY_HOUR=false` keeps the old reads.

### Changed

- **Time zone data in the Docker images**: the backend and frontend images include `tzdata`, so a `TZ` variable set on the container also applies to `date` and the other system tools, which stayed on UTC. Without `TZ` nothing changes.
- **Time zone setting in Docker Compose**: `TZ` in `.env` is passed to the backend, worker, frontend and log collector containers of the bundled compose files (#349, thanks @EmanueleIannuzzi). The databases keep running on UTC: ClickHouse does not start with an empty `TZ` and returns times in its own zone, which LogTide reads as UTC.
- **Traces look like the rest of the app**: the trace list, Operations, Analyze and the service map use the same header, filters, cards and tables as Logs. The duration filter sits under the status, with the value of each percentile.
- **Compressed API answers**: JSON answers over 4 KB are sent gzipped to clients that accept it, so installs without a compressing proxy send far less. A trace of 20,000 spans went from 5.6 MB to 0.3 MB.
- **Service map reads its range only**: the map read the whole project whatever the time range, and on MongoDB it failed above about a million spans. It now reads the spans of the range and looks for their callers up to one hour before it: a call from a span that started earlier than that is not drawn.
- **Trace list and services on TimescaleDB**: the newest page of one project is read straight from its index instead of sorting every trace of the range, and migration 093 adds an index for the service filter, which walked the traces of every project.
- **Long span analytics read hourly totals**: Operations, Analyze, the latency heatmap and histogram, span charts and service health over more than 6 hours add up totals kept per project and hour instead of reading every span, on TimescaleDB and MongoDB. They are used only where they save work (from about 100,000 spans in the range), so small installs read the spans as before. Counts, errors and averages stay exact; percentiles are within 1.6 percent. On 15.8 million spans over 23 days, nine analytics reads took 29.5 s instead of 148.9 s on TimescaleDB; on MongoDB a 30 day read of 13 million spans takes 2 to 12 s instead of 50 to 132 s, which went over the 30 s limit. The totals of existing spans are built in the background after the upgrade, newest hour first. `SPAN_TOTALS=false` turns them off on every engine.
- **Hourly span totals on ClickHouse (opt-in)**: with `CLICKHOUSE_SPAN_TOTALS=true`, ClickHouse keeps the same totals in a projection of `spans`. For projects with about 10 million spans a day or more a week reads 2 to 5 times faster; below that they gain nothing, so they are off by default. They cost more insert and merge CPU, 6 to 7 percent more disk and slower span deletes.
- **Long trace ranges in a fraction of a second**: the trace list total, facets, volume chart and stats over more than 6 hours read hourly totals of the trace summaries on every engine, and on ClickHouse the list reads only the hours that hold the page. The numbers stay exact. On 30 million traces over 30 days: TimescaleDB facets 77 ms instead of 5.6 s and volume 22 ms instead of 8.1 s; MongoDB stats 93 ms instead of 77 s and facets 367 ms instead of more than 5 minutes; ClickHouse list 0.38 s instead of 11.9 s and stats 0.23 s instead of 4.7 s. The live tail on ClickHouse reads its last seconds in two queries.
- **Attribute search uses an index**: searching traces and spans by an attribute value (`user.id = 123`, also with `in`) uses an index on TimescaleDB (GIN on span attributes, migration 097, for chunks created after the upgrade), ClickHouse (skip index over span attributes, for parts written or merged after the upgrade) and MongoDB (an indexed `attribute_tokens` field). A rare value over a day went from about a second to a few milliseconds on 10 million spans; over 30 days on TimescaleDB from about 20 s to 3 to 6 s, since compressed chunks cannot hold the index. Contains, not equals and exists work as before. On MongoDB a value with more than 2,000 matches in the range is read as before. Cost on MongoDB: about a third fewer spans per second when ingestion runs at full speed, 21 percent more disk on spans and slower retention deletes; at a few hundred spans per second that is well under 1 percent of a core. On TimescaleDB older than 2.14 migration 097 indexes every existing chunk and blocks writes to spans while it runs: upgrade TimescaleDB first on large installs.
- **Faster span list**: the span list no longer reads the events and links of each span, and the trace live tail no longer counts every matching trace each second. A request for several projects checks access with one query.
- **Fewer requests per page**: every page asked for the projects, the limits and their health up to three times while opening, and each trace view also loaded data of the others. Both are gone.
- **Side sheets slide in and out**, and a click outside the trace peek closes it. Every refresh icon turns while its data loads.
- **Retention says when a delete did not run**: a span or trace delete that fails no longer counts as a successful run, and the next nightly run repeats it.
- **Trace spans API takes a limit**: `GET /api/v1/traces/:traceId/spans` accepts `limit` (1 to 10000, default 10000) and returns `total` next to the spans, so a trace larger than the limit is loaded up to the limit and the page says how many spans are shown out of the total.
- **Operation stats can be narrowed**: `GET /api/v1/traces/operations` accepts `operation` to return a single operation by exact name, and `kinds=all` to cover every span of the operation instead of only entry spans, spans sent without a kind included.
- **Spans with an all zero span id are rejected**: OTLP spans whose span id is all zeros are no longer stored; they are counted in `rejectedSpans` in the response. They used to be stored.
- **Cleaner OTLP trace responses**: a fully valid trace batch no longer returns an empty `errorMessage` key.
- **Clicking the selected span keeps it selected**: in the trace waterfall a second click on the selected span no longer deselects it. Press Escape or use the close button of the span panel to deselect.
- **Trace list filters on the root**: `GET /api/v1/traces` and the facets and volume endpoints accept `rootService` (the service of the root span, which is the service the table shows) and `operationExact` (the exact name of the root operation). The existing `service` and `operation` filters behave as before. `GET /api/v1/traces/stream` takes the same filters as the list.
- **Larger trace list pages**: `GET /api/v1/traces` accepts `limit` up to 200 (it was 100). The page size on the traces page is 50 by default and can be 100 or 200; the choice is remembered.
- **Source pages page their traces**: the Traces tab of host and service source pages now lists 50 traces per page (it was 20) and has the same page size selector as the traces page.
- **Stable service colors**: a service keeps the same color across the trace list, the peek sheet and the trace detail page within a project.
- **Trace page URL**: the traces page keeps its state in `tab`, `peek` and `view` (the id of a saved view). Old `?view=map` and `?view=list` links still open the right view.
- **Saved searches have a kind**: saved searches now carry a `kind`, `logs` or `traces` (migration 088, every existing search becomes `logs`). Trace views never show up in the log search and the log search lists only `logs`; both kinds count against the same saved search limit.
- **Trace stats are computed in the engine**: `GET /api/v1/traces/stats` gets the totals, average, maximum and error count from the storage engine on TimescaleDB, ClickHouse and MongoDB, and the error rate is the error count over the real total.
- **Trace analysis helpers moved to `@logtide/shared`**: the span tree, timing, critical path, service share and trace stats functions now live in the shared package, so the backend (MCP summaries) and the frontend use the same code.
- **`ANALYTICS_TIMEOUT_MS` covers span analytics on TimescaleDB**: the time limit already applied to log analytics on ClickHouse and MongoDB; it now also limits span analytics on TimescaleDB (as a `statement_timeout` on the query), and a span query past it ends as a timeout error on all three engines. Unset keeps 30 seconds, `0` disables it. Span analytics use one TimescaleDB connection per request, and on ClickHouse a group by with very many values spills to disk instead of running out of memory. The storage migration script runs without the limit, and a digest whose slowest spans take too long is sent without them.
- **Time limits on the trace list, facets and volume**: they stop at `ANALYTICS_TIMEOUT_MS` on every engine and answer `504`, like the span analytics. Trace facets use one database connection on TimescaleDB instead of three, and the live trace stream stays open when one poll takes too long.
- **Metric alert messages**: Slack, Discord and Teams messages of metric alerts show the value, the threshold and the group (they used to say "0 logs in 5 min"). Group names are shown on one line, cut at 200 characters per value, and incident titles and in-app notifications are cut at the size of their columns.
- **Metric alert edited while it is evaluated**: a metric rule that is edited or snoozed while its query runs is evaluated again at the next check, instead of notifying with the old definition.

### Fixed

- **Metrics host and service pages kept the server busy**: opening a host, a service, the Sources list or the catalog side list read every metric point of every host in the range, three times, and the page asked again every minute even while the previous request was still running. On 27 million points a 24 hour host page took 11.4 s and 85 s of CPU; it now takes 23 ms. A small table of which source sends which metric is kept at ingestion (migration 095) and the existing history is filled in by the worker after the upgrade.
- **Deleting an organization always works and removes everything**: on TimescaleDB the delete failed as soon as a project of the organization had stored logs; on ClickHouse and MongoDB it went through and left every log, span, trace and metric of its projects behind, and on every engine its audit log, alert history, uptime results, usage counters and webhook deliveries stayed. The organization now disappears at once (members, keys, tokens, invitations, status pages; its name is free again) and a worker removes all its data on every storage engine within minutes, whatever the timestamps of the rows. A deleted organization accepts no new members, projects or keys, also from extensions (migrations 098 and 100).
- **Deleting an account**: it failed when an organization the user owned, or a project the user created elsewhere, held logs. The organizations the user owns are deleted with the account and purged as above; projects, incident comments and history entries and invitations the user created in other organizations stay there, shown as from a deleted user (migrations 099 and 101). Sessions and personal tokens stop at once.
- **Project purge and retention reach every timestamp**: rows dated before 1970 or after 2100 (a client with a broken clock) were never removed by the purge of a deleted project and, on ClickHouse and MongoDB, never by retention. Ingestion still accepts any timestamp, so old data can be imported.
- **Deletes and updates on compressed TimescaleDB data** (TimescaleDB before 2.29): a delete or update that the planner ran with a bitmap scan reached only the rows that were not compressed and reported success. Retention and project purges could leave logs, spans and metrics behind, audit log retention could keep entries past the configured retention and then fail every night, incidents created from detection events older than 14 days could link only some of them, and rarely an alert stayed not notified or a pipeline field was missing. Every such statement now reaches every row. The first audit retention run after the upgrade deletes the whole backlog.

- **Live tail on the traces page**: it now applies the root service, status, duration and root operation filters of the list, and stays light in long sessions. It also works when the API is served from a different origin than the app, where the browser used to block it.
- **Enter and Space on focused controls**: page shortcuts no longer take over Enter and Space when a button, link, tab or menu item has focus.
- **ECharts toolbox on the latency chart**: the latency chart on the traces page no longer shows the ECharts toolbox.
- **Traces from older LogTide SDKs**: spans sent by the .NET SDK up to 0.9.4 were stored with the service `unknown`, a duration of 0 and empty attributes, because it names fields in snake_case and sends timestamps as numbers. They are now read correctly. An event whose attributes are a plain object (PHP SDK up to 0.8.2) or malformed attributes on one span no longer make the server refuse the whole request.
- **OTLP trace responses now report rejected spans**: when some spans of an OTLP trace request were rejected (for example because masking failed or the span id was invalid), the response said everything was accepted. It now returns `partialSuccess` with `rejectedSpans` and an `errorMessage` saying why.
- **Trace stats on large ranges**: on ClickHouse and MongoDB (and on TimescaleDB with an operation filter) the traces page stats loaded up to 100,000 traces into memory and computed the totals, average, maximum and error rate from that sample, so they were wrong when more traces matched. They now come from the engine over every matching trace.
- **Drag to select on the latency chart**: dragging on the trace latency chart did nothing because the brush was armed before the chart had its brush component, so the duration filter could not be set by dragging. It is now armed after every redraw.
- **ClickHouse log analytics timeouts**: the ClickHouse client gave up at the same 30 seconds as the server time limit, so the log count, histogram and facets reads that ran out of time could end as a bare client error instead of the `503` "query took too long". These reads now use a client that waits longer than the limit, and the client's own timeout is also reported as a query timeout.
- **Service map on ClickHouse**: a call is matched to its caller within the same project. When a trace crossed two projects with equal span ids, the service name and the call count of the other project could show up on the map.
- **Deleting big projects and old data on TimescaleDB**: the purge of a deleted project failed every night once it had more than 100,000 compressed logs or spans (`tuple decompression limit exceeded`), and so could the retention of an organization. The delete now runs in pieces that stay under the limit.
- **Trace summaries on MongoDB**: purging a project or applying the retention of an organization deleted its spans and left its trace summaries behind. They are deleted too, and the nightly cleanup uses an index instead of reading whole collections.
- **Span retention on TimescaleDB** no longer reads the spans of every project to find which trace summaries to delete.
- **Service map on MongoDB**: a call is matched to its caller within the same trace. Matching by span id alone could credit a call to the wrong service.
- **Storage migration from ClickHouse to TimescaleDB** writes spans again: every span was refused before.
- **Units per minute**: metric values in units per minute were formatted as per second.
- **Metric alert groups with very long names**: two such groups could share one PagerDuty incident. Dedup keys and resolve ids now use a hash for keys over 200 characters (an incident of such a group that is open during the upgrade will not auto-resolve in PagerDuty).
- **Group names in Discord and Teams**: a `[text](url)` inside a group name or any event text could show as a link. Markdown links are now disabled in those messages.
- **Failure in the incident step of an alert run** no longer drops the notifications of a run that was already committed.

## [1.8.2] - 2026-12-13

### Added

- **Private CA certificates for outbound connections**: the compose files now pass `NODE_EXTRA_CA_CERTS` to the backend and the worker, and `.env.example` explains how to mount a PEM file with your own CA. Use it when the OIDC identity provider, the LDAP server, the SMTP server or a webhook target has a certificate signed by a private CA; without it the connection is refused, and for OIDC the sign-in fails at discovery.

- **Turn off email and password sign-in**: the built-in "Email & Password" provider in Admin > Auth providers now has a switch, so an instance can be SSO only. With it off, `/login` and `/register` answer `403` with code `PASSWORD_AUTH_DISABLED` (a refused login is audited as `auth.login_failed` with reason `password_auth_disabled`), password reset is not offered, the sign-in page shows only the other providers and Account > Security no longer shows the change password form. To avoid locking the instance, the switch is refused unless another provider is enabled and at least one active admin has already signed in with it, and from then on the provider those admins rely on cannot be disabled either. If the external provider breaks, start the backend with `AUTH_FORCE_LOCAL_LOGIN=true` to turn email and password sign-in back on at startup. Admins can still create users and set passwords from the admin pages; those passwords work again once the switch is back on.
- **Encrypted ID tokens (JWE) for OIDC**: sign-in failed with "unsupported operation" when the identity provider encrypted the ID token, which Authentik does as soon as an encryption key is selected on the provider. An OIDC provider now has an optional "ID token decryption key": paste the PEM private key that matches the encryption certificate set on the identity provider (RSA, EC P-256 or X25519; PKCS#8 or PKCS#1, without a passphrase). The key is stored like the client secret, never returned by the API, and can be replaced or removed from the edit dialog. Without a key, the sign-in error now says that the provider sent an encrypted token instead of a generic failure.
- **Trust emails from an OIDC provider**: an OIDC provider has a new switch "Trust emails from this provider" (`trustEmail` in the provider config, off by default). Sign-in was refused with "Please verify your email address with your identity provider" when the provider sent `email_verified: false`, which Authentik does by default because it does not verify emails itself. With the switch on, emails from that provider count as verified: the sign-in goes through and the identity can be linked to an existing account with the same email. Turn it on only when users cannot set their own email in the provider, otherwise someone could claim the email of an existing account.

### Fixed

- **Auth provider switch showing the wrong state**: after a disable that was cancelled or refused by the server, the switch on the provider card stayed off while the provider was still enabled. It now always follows the real state.

- **Getting started panel squeezing the sidebar in a short window** (#346): with the panel expanded and the browser window around 600 px tall, the sidebar navigation shrank to a sliver. The checklist items now scroll inside the panel once the window gets short, so the navigation keeps about half the window and the panel header with the collapse and dismiss buttons stays in view.

- **OTLP endpoints unreachable behind a proxy that forwards only `/api`**: the OTLP routes lived only at `/v1/otlp/{logs,traces,metrics}`, so with one domain and a reverse proxy sending `/api` to the backend (nginx set up by hand, or the bundled Traefik compose file) no exporter could reach them. The same routes now also answer at `/api/v1/otlp/{logs,traces,metrics}`, and the Traefik compose file forwards `/v1/otlp` to the backend. The connect page and the setup snippets now show the `/api/v1/otlp` URLs, which work in every setup; the old paths keep working. Found with the Proxmox VE OpenTelemetry metric server.
- **Wrong path with a gzip body answered 400 instead of 404**: a request to a route that does not exist had its body parsed before the 404 was sent, so a compressed payload came back as `Body is not valid JSON` and looked like a payload problem. Unknown routes are now answered with 404 before the body is read.

- **OTLP timestamps written as JSON numbers**: `timeUnixNano` sent as a JSON number instead of a string (the Proxmox VE OpenTelemetry exporter does this) was ignored, so those logs, spans and metric points were stored with the time they were received. Numbers, and numbers in exponent form, are now read as the timestamp.
- **OTLP requests refused without a reason in the log**: a request body that could not be decompressed or was not valid JSON got a `400` with the reason only in the response, and for metrics nothing was logged. The backend log now has a line with the cause for logs, traces and metrics.


## [1.8.1] - 2026-12-12

### Added

- **Extension API: inactive organizations and sign-in events**: `api.orgs.listInactive({ before, limit?, afterId? })` pages through organizations where no member has signed in since a date, `api.orgs.listForUser(userId)` lists the organizations of a user with the role, and `api.auth.onLoginSucceeded(listener)` tells an extension each time a user signs in (password, registration, provider or `sessions.create`). The listener never delays the sign-in and cannot fail it. Additive, `apiVersion` stays 1. See `https://logtide.dev/docs/extensions/`.
- **Pause an organization**: a new switch `organization.active` (default on) lets an operator or a hosted billing extension pause an organization. While it is off, ingestion is rejected on every path (REST, OTLP, receivers, heartbeat pings) with `403 capability.organization.active.denied`, the uptime scheduler skips its monitors, and the app shows a banner that re-checks on its own (a few times after load and when the tab becomes visible, plus a "Check again" button) and clears after the organization is resumed; the worker process picks the change up within the 5 minute capability cache. Data stays readable and sign-in, settings and billing keep working. Nothing changes without an entitlement row. See `https://logtide.dev/docs/hosting/`.
- **More per-organization limits and switches**: eleven new capabilities let an operator cap or turn off parts of the product for an organization, through entitlements, the admin API or `CAPABILITY_DEFAULTS_JSON`. Count limits: `monitors.max` (uptime monitors, disabled ones included), `monitors.min_interval_seconds` (lowest check interval; the scheduler also keeps existing monitors at or above it without rewriting their stored interval), `status_pages.max` (projects with a public status page, checked when a page is turned on or a project is restored), `members.max` (members plus pending invitations), `sourcemaps.max` (stored source map files, re-uploading the same file does not count), `pipelines.max` (log pipelines, a YAML import replacing the same scope does not count), `pii.max_custom_rules` (custom and field name PII rules, built-in rule settings are not counted) and `correlation.max_custom_patterns` (custom identifier patterns). Switches: `errors.enabled`, `sessions.enabled` and `web_vitals.enabled`; when off, the REST routes of the area answer `403 capability.<key>.denied`, the MCP tools fail with a "not enabled" tool error and return no data, the app shows a locked panel, and new-error notifications and the digest's new-error-groups section are not sent, while ingestion and storage continue so the history is there when the switch goes back on. Everything defaults to unlimited or enabled, so nothing changes without entitlements. Count limits show current against limit on the Usage page, and an organization already over a limit keeps what it has and cannot add more. Outbound webhooks are capped by the existing `notifications.max_channels`. See `https://logtide.dev/docs/hosting/`.

### Security

- **Source map release path traversal (authenticated)** (CWE-22): the `release` field of a source map upload was stored as sent and only reduced with `path.basename` in the storage layer, and `path.basename('../')` is `..`. A user with a `full` API key for their own project could upload a map with release `../` and then delete that release, which removed the whole source map storage directory for every organization on the instance (the database rows stayed, so stack traces silently stopped being unminified). The upload now refuses with a 400 a release that is empty or whose last path segment is `.` or `..` (`../`, `..`, `a/..`). A release with a separator such as `frontend/1.2.3` is still accepted: the database keeps it as sent and on disk it is normalized to its last segment (`1.2.3`), as before, so two releases of one project that share the last segment share a directory. The storage layer refuses any project, release or file name that is empty or a dot segment and checks that the resolved directory sits below the project directory, on store, read and delete. Rows written by an older version with such a release can still be deleted; their delete no longer touches the disk. Reported by kta1kri (https://github.com/kta1kri).
- **SigmaHQ rule download pinned to the rules repository** (CWE-918): the rule paths sent with a SigmaHQ sync were appended to the download URL as they were, so a path with `../` segments made the backend fetch a file from another GitHub repository and import it as a rule, and the download helper itself fetched any value starting with `http` unchanged (no route passed it one). The download now only goes to `.yml`/`.yaml` files under `rules/` of the SigmaHQ repository on `raw.githubusercontent.com`, over https and without following redirects; anything else is refused before a request is made.
- **Grok pipeline steps are time-boxed**: text outside `%{...}` in a grok pattern is a regular expression written by the pipeline author, and it ran on the ingestion path with no limit, so one catastrophic pattern could stall log processing for the whole instance. Grok matching now runs in the same guarded worker thread as Sigma `|re` patterns: a pattern that passes 100 ms on a log line is dropped from then on (the step extracts nothing) and the rest of the pipeline keeps running.
- **Two regular expressions no longer slow down on crafted input**: the logfmt parser took quadratic time on a long run of letters or digits with no `=`, and the project slug generator ran a trimming regex over the project name. The first now anchors keys at the start of a word (same results), the second builds the slug without a regex (same slugs).
- **Log lines no longer use request values as format strings**: five `console.error` calls built their first argument from a rule name, monitor action or error object, so a `%s` or `%o` in those values was read as a format directive. The values are now passed as arguments.
- **Dependency updates for published advisories**: `mongodb` 6.21 to 7.10 (GHSA-qmhq-mh7j-xr7c, SRV lookup could send database traffic outside the expected domain; GHSA-77w5-j825-v4qm, a timed out operation could hand a reply to another caller), `ws` to 8.23 (GHSA-37g9-w4hg-h9qr, memory exhaustion through automatic pong replies) and `cross-spawn` to 7.1 (GHSA-ghv9-86vm-4v8m and GHSA-m6qr-m48x-3xhh, Windows only, build tooling). The MongoDB driver 7 needs Node.js 20.19 or newer; the published images already run a newer Node.js.

## [1.8.0] - 2026-12-04

### Added

- **New Metrics: sources, explore and catalog**: the Metrics page is rebuilt from scratch around who sends the data.
  - **Sources** (the first screen) lists every host and service that sends metrics across the organization's projects, in one table grouped by kind. Hosts show status, CPU, memory, fullest disk, network and load with colored meters and a trend; services show requests per second, error rate and p95 with sparklines. The worst status sorts first, and every non-ok status says why ("Disk / at 93%", "No data for 14 min").
  - **Host and service pages**: header with status and host info, then tabs. A host has Resources (CPU by state, memory, load, swap, filesystems by mountpoint, disk and network throughput), Hardware (the former Monitor > Hardware page), Services running on it, Logs, Traces and every metric it sends. A service has an overview with requests, errors and latency, the hosts it runs on, Logs, Traces and its metrics.
  - **Explore**: several metrics in one chart (queries A to F), filters and group by on data point or resource attributes (`host.name`, `service.name`, `k8s.pod.name`...), time and space aggregation, top N with an "Other" series, formulas (`A / B * 100`), compare with the previous hour, day or week, auto refresh, and a shareable link. Grouping by a source (host, service, container) shows one small chart per source by default. Suggestions offer one-click breakdowns.
  - **Catalog**: every metric with its type, unit, description, projects and last seen, plus its attributes, the sources that send it and the dashboards that use it.
- **Customize a source view**: a host or service page can be saved as a dashboard with one click. The dashboard keeps every panel, gets a selector for the host or service, and can take panels from any other source, so an app and its VPS can share one page.
- **Dashboard variables and the new metrics panel**: dashboards can declare variables (a host or service selector at the top, stored with the dashboard and in the URL), a project variable scopes every panel that reads all projects, and the new metrics panel runs any explorer query across several projects with a live preview while it is edited. Existing metric chart and metric stat panels are converted automatically (dashboard schema version 2).
- **Metric alerts**: alert rules on any metric query, created from the explorer with "Create alert": above or below a threshold over a window, for N checks in a row, per group when the query is grouped. They use the same lifecycle, notifications, incidents, snooze, re-notify and webhooks as the other alert rules, count toward the alert rule limit, and show their groups, values and a chart in the incident. A group that stops sending data is resolved with reason "no data" after 10 checks and at least an hour.
- **Service RED from HTTP metrics**: a service without traces still gets requests per second, error rate and p95, computed from its `http.server.request.duration` (or the older `http.server.duration`) histogram.
- **MCP endpoint for AI agents** (#339): `POST /mcp` serves a Model Context Protocol endpoint (Streamable HTTP, stateless) so agents such as Claude Code and Cursor can work with LogTide data. Nine data kinds: logs (search, context, correlation, `wait_for_logs` to follow new logs), traces, metrics (list, labels, `query_metric`, overview), alerts (rules, history, notification channels by name and type), security (incidents, detections, Sigma rules, detection packs), errors, monitoring (monitors, status incidents, maintenances, project health, hardware hosts), dashboards and saved searches, and sessions with web vitals. Opt-in write for alerts, security, errors, monitoring and dashboards: create and edit alert rules, snooze, triage incidents and error groups, comment, enable Sigma rules and detection packs, pause monitors, schedule maintenances, create dashboards, panels and saved searches. Writes run the same checks as the REST API (validation, limits, ownership, role) and are audited with the token. No tool deletes anything, and disabling a detection pack stays in the UI. Webhook URLs, channel configuration, email recipients and monitor credentials are never returned. LogTide account emails (members, assignees, authors, recipients) are never returned either; values that come from your own log data, such as the session `user` field, are returned as stored and may contain an email. Every tool is limited to the projects of the credential. It accepts project API keys of type `full` (read only: logs, traces, metrics, alerts) and access tokens. List results are shortened for an agent context window. If the API and the frontend share one origin behind a reverse proxy, route `/mcp` to the backend like `/api`. See `https://logtide.dev/docs/mcp/`.
- **Access tokens**: MCP-only credentials (`lta_` prefix) owned by an organization (Settings > Access tokens, owners and admins) or by a user (Settings > Account > Access tokens). The creator picks the data kinds (logs, traces, alerts, metrics, security, errors, monitoring, dashboards, sessions), read or read and write for the five kinds that can change data, the projects or all of them, and an optional expiry. Tokens are read-only unless writing is chosen at creation. Personal tokens are limited to what the user can access at the time of each request, and revoking or expiring a token takes effect immediately. The new `access_tokens.max` capability limits organization tokens.
- **Access primitives for extensions**: extensions can now look up users and organizations by email or slug, create verified users without a password, open and revoke login sessions, clear a local password, list and manage organization members (never the owner), and register a login guard that is consulted before every login, registration, password reset and provider sign-in and can send a user to another URL. Member changes, session changes and password removal are recorded in the audit log. The extension API stays at version 1 and without extensions nothing changes. The login page becomes two steps only when a frontend extension provides `loginDiscovery`. See [the extensions guide](https://logtide.dev/docs/extensions/).
- **GeoIP labels for tables** (#308): the GeoIP pipeline step also writes `geo_label`, the place without coordinates (`Rome, Italy`), for Top N and log tables. An option on the step shortens country names in the label (`New York, USA`, `London, UK`), off by default. A second option writes `geo_hit`, the label joined with the host the client reached and an optional role read from another metadata field (`New York, USA → host.domain.com - agent`), so one Top N column ranks where requests come from and what they hit. The host comes from `http_host` by default, is reduced to a bare hostname so full URLs do not multiply the rows, and logs without it get no `geo_hit`. `geo_place` and the geo map are unchanged. Applies to logs processed after the change.
- **Reserved organization slugs**: `RESERVED_ORGANIZATION_SLUGS` takes a comma separated list of slugs that organizations may not use. Existing organizations keep theirs.

### Changed

- **Hardware health next to host resources**: Monitor > Hardware still lists every host with its hardware status, components and findings, now across all the projects in scope, and a host opens the Hardware tab of its page in Metrics, next to CPU, memory and disks. The Metrics host list shows the hardware status too, with status tiles to filter by health.
- **Operating system and CPU count on the host page**: with hardware agent 1.2.0 (released separately) the host header shows the operating system from `os-release` (for example `Debian GNU/Linux 12 (bookworm)`) and the number of logical CPUs. Older agents keep showing the kernel version.
- **Metric units**: the unit and description sent over OTLP are kept (metric catalog, migration 081) and used everywhere: bytes, rates, durations, temperatures and percentages are formatted on axes, legends and tables.

### Fixed

- **Histogram metrics**: percentiles, averages and rates of OTLP histograms are now computed from their buckets on every storage engine, with cumulative histograms turned into per-interval deltas (counter resets handled) and exponential histograms converted to a fixed bucket grid at ingest. Before, p95 of a histogram metric was computed over its running sum.
- **Counter rates**: delta and cumulative sums are told apart using the OTLP aggregation temporality, so rates of delta counters are no longer wrong.
- **Metrics no longer averaged across hosts**: every chart can split by host or any resource attribute; the old page mixed every host of a service into one line.
- **Disabling a detection pack no longer deletes anything**: the rules it created are turned off and kept, so detection history, exceptions and notification channels survive. Enabling the pack again turns its rules back on, including ones you had switched off individually, and refreshes rules whose YAML you did not edit from the pack definition; rules whose YAML you edited keep your version. Enabling also refuses notification channels of another organization and checks the active rule limit only for rules that become active.
- **Reserved `pack-` rule ids**: Sigma import and SigmaHQ sync no longer accept a rule whose id starts with `pack-`, so a rule of yours can never be mistaken for a detection pack rule. Import answers with a clear error and sync skips the rule.
- **Incidents no longer mix projects**: automatic grouping now keeps detections of different projects in separate incidents, and each incident belongs to the project of its detections. Existing incidents are left as they are.
- **Dashboards stay in your organization**: a dashboard can only be attached to an active project of its own organization, and every panel can only point at active projects of its organization, whether it is created, edited, imported or duplicated through the API or by an AI agent.
- **Monitor changes are audited**: creating, editing and deleting a monitor now writes an audit log entry with the monitor name, type and changed field names, never its target or credentials.


## [1.7.2] - 2026-11-25

### Added

- **Host resource metrics from the hardware agent** (`logtide/hw-agent` 1.1.0, released separately): a new `system` collector, on by default, sends CPU utilization per state, load average, memory and swap, filesystem usage, disk and network throughput and uptime as `system.*` metrics, so a host shows up in Metrics next to its `hw.*` health signals. Agents with an explicit `LOGTIDE_HW_COLLECTORS` list need `system` added. In Docker, mount the host root (`-v /:/host:ro`, a commented line in the compose file) for filesystem usage. The compose file already follows the `1` tag, so `docker compose pull` picks it up.

### Changed

- **Log context opens on the log**: the context dialog now scrolls to the selected log once the surrounding logs have loaded, instead of starting at the top of the 25 earlier ones. Each row has a single "Copy log as JSON" action (the per-field copy buttons are gone there) and a "View JSON" expander with the same highlighted JSON as the log details panel.
- **Log details actions in the JSON view**: "View context" and "View exception details" are available from the JSON tab too, not only from Details.
- **Tooltips on log detail buttons**: the icon buttons on each field (copy value, copy field path, show only, hide, add as column) now say what they do on hover and keyboard focus.
- **Facets sample size**: facets now count the newest 20,000 matching logs (was 100,000). Top values are the same in practice and the panel says when a sample was used.

### Fixed

- **Slow facets and log list on ClickHouse**: on projects whose logs carry large metadata (request or response bodies), loading facets could take 20 seconds and the first page of logs several seconds, because every scanned row's metadata was read and sorted before the sample or page was cut. Both now pick the rows first from the time, id and filter columns and read the full rows only for those: on a production project with 40 KB of metadata per log, facets went from 21 s to under 2 s and the log list from about 3 s to 65 ms.
- **Log detail keys breaking mid-word**: on a narrow screen the metadata keys in the Details view wrapped in the middle of a word; they now wrap only after `.`, `_` or `-`.
- **Sidebar polish**: the line under the logo now lines up with the header's bottom border, and every scroll area inside the app (sidebar, panels, tables, dialogs, JSON and code blocks) uses a thin scrollbar in the theme colors instead of the wide native one. The page scrollbar is unchanged.


## [1.7.1] - 2026-11-24

### Added

- **Second IP reputation source: the NetAPI honeypot list** (#333): SIEM enrichment now also checks the [NetAPI honeypot feed](https://netapi.com/compromised-ips/), the IPv4 addresses that attacked NetAPI's sensor network in the last 48 hours. An address on it is marked malicious with source `NetAPI` (the IPsum score is kept when IPsum lists it too); everything else gets the IPsum verdict as before. The list (about 0.4 MB) is refreshed hourly with `If-Modified-Since`, so an unchanged list costs a 304; the API server re-reads the file when the worker has replaced it. The data is CC BY 4.0: the IP reputation card shows "Listed by NetAPI honeypot feed (CC BY 4.0)" with a link on every NetAPI hit, and the attribution is part of the reputation data. Turn it off with `NETAPI_REPUTATION_ENABLED=false` (nothing is downloaded or looked up then). The enrichment update job now runs hourly; GeoLite2 and IPsum still refresh once a day. A process whose first download failed (for example the API server at startup) picks the list up as soon as the worker has written it, the file carries the server's `Last-Modified` so the conditional request does not depend on the local clock, and each process downloads to its own temp file. Contributed by @slavaolesik.
- **Limits shown before you hit them**: the project limit of an organization (`projects.max`) and the per-user organization limits (`MAX_ORGANIZATIONS_PER_USER`, `MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH`) used to surface only as an error after the attempt. The Projects page now shows the count against the limit ("2 of 2 projects"), and at the limit it explains why, links owners and admins to plan and usage, and turns off "New project" and "Restore". The "Create organization" dialog shows how many organizations you own and created this month against your limits, and says which limit is reached instead of letting the request fail. New `GET /api/v1/organizations/limits` returns those numbers for the signed-in user, and the two `403` denials include them. Instances without limits look exactly as before.
- **Per-user organization limits in the admin**: instance administrators can raise, lower or lift the organization limits for one user from Admin > Users > (user) > Organization limits (or `PATCH /api/v1/admin/users/:id/organization-limits`). Each limit is the instance setting, a custom number (0 blocks the user) or no limit; it also applies to ownership transfers and on instances that set no limit. Changes are audited as `user.organization_limits_changed`. Migration 080.
- **IP ranges in API key allowlists**: the "Allowed origins and IPs" list of an API key now accepts CIDR ranges (`203.0.113.0/24`, `2001:db8::/64`) next to single addresses, origins and hostnames. A range that is not valid CIDR is refused when the key is created.

### Fixed

- **Organization limit error showed a code**: creating an organization over a limit showed `organization_limit_reached` instead of the sentence the server sends with it.
- **Hardware Health detection pack missing from the gallery**: the pack shipped in 1.7.0 but no page listed its category, so it could not be enabled from the UI. It is now in Alerts > Detection packs with the other operational packs, where the docs and the link on the host page already pointed.
- **API key IP allowlist rejecting allowed clients**: addresses were compared as plain text, so `203.0.113.7` did not match a client seen as `::ffff:203.0.113.7` (the usual form on a dual-stack listener) and an IPv6 address had to be typed exactly as the server spells it. Addresses are now compared by value. A listed IP is also accepted when the request carries an `Origin` header, and the 403 names the address the server saw (`request IP: ...`), which is the proxy's address when LogTide runs behind a reverse proxy or Cloudflare without `TRUST_PROXY` set.

## [1.7.0] - 2026-11-14

### Added

- **Hardware health**: a new Monitor > Hardware section (shortcut `g h`) that watches the physical health of bare-metal and homelab hosts and warns before a component fails. It covers disks (SMART for HDD/SSD, NVMe health log: reallocated and pending sectors, uncorrectable errors, media errors, wear, spare, temperature), ECC memory (corrected and uncorrected errors per DIMM from EDAC), CPU (temperatures against their limits, thermal throttling), cooling (fans, board temperatures), power (PSU state and redundancy, voltages) and physical network ports (CRC errors, link flaps). Each host gets a status per component, the findings that explain it and 7 day trends.
  - **Hardware agent** ([logtide-dev/logtide-hw-agent](https://github.com/logtide-dev/logtide-hw-agent), MIT, image `logtide/hw-agent`, released separately starting at 1.0.0): a small agent (Python, no dependencies, Docker image or systemd unit) reads smartctl, EDAC, hwmon, thermal throttle counters, IPMI sensors and the BMC event log, and sends them as OTLP metrics with the project API key. Hardware lines from the kernel log and BMC events are sent as logs (service `hardware`). New compose profile `hardware` (`HW_AGENT_API_KEY`).
  - **Health rules** look at trends, not only thresholds: a disk that reallocated 10 sectors in a week or a DIMM that logs corrected errors every day is flagged even when SMART still says "passed". A device that stops reporting (a disk dropping off the bus, a pulled PSU) is a finding too. Changes need to hold for a few minutes before they count, and a recovery for 10 minutes, so a sensor hovering at its limit does not flap.
  - **Incidents and notifications**: a degraded host opens an incident (new source `hardware`) and notifies through the new `Hardware health` event type in notification routing (channels, email fallback, PagerDuty, webhooks `hardware.health.degraded` / `hardware.health.recovered`). Hosts can be muted or forgotten by owners and admins.
  - **Hardware Health detection pack**: Sigma rules for kernel and BMC hardware events (ECC and machine check errors, APEI, disk I/O errors and link resets, NVMe timeouts, PCIe AER, thermal and power supply events). It works on any kernel log shipped to LogTide, with or without the agent.
  - Virtual machines are detected and shown as "No sensors": hardware sensors are not exposed inside a VM.
  - New capability `hardware.max_hosts` (unlimited by default).

### Changed

- **Clickable rows in traces**: in /traces a click anywhere on an Operations row filters on that operation, and a click anywhere on a trace row opens the trace (Ctrl or middle click opens it in a new tab).
- **Shorter operations list**: the Operations card shows the 8 slowest operations with a "Show all" toggle, so the trace list is no longer pushed far down the page. A selected operation stays visible.

### Fixed

- **Login page while signed in**: opening `/login` or `/register` with an active session now goes to the dashboard instead of showing the sign-in form, which looked like being logged out.


## [1.6.4] - 2026-11-10

### Added

- **Odoo log parser**: new built-in `odoo` parser for pipeline steps. It reads Odoo's default log format (`timestamp pid LEVEL db logger: message`) into `timestamp`, `pid`, `level`, `odoo_level`, `dbname`, `logger` and `message`, and for the `werkzeug` access lines also `client_ip`, `http_method`, `http_path`, `http_status` and the perf info (`query_count`, `query_time`, `remaining_time`, `duration_ms`). ANSI colors are stripped first. Tracebacks span several lines, so join them in the shipper (for example a Fluent Bit multiline parser).
- **Odoo receiver**: new `odoo` receiver adapter for Odoo 17+ Automated Actions with "Send Webhook Notification". Each call becomes one log (`<model> <name> → <state>`) with the record fields under `metadata.odoo.fields`. Needs migration 078.

### Changed

- **ClickHouse server log at warning level**: the bundled ClickHouse config now sets the server's own log (`clickhouse-server.log`) to `warning` instead of the image default `trace`. At trace level it was the largest source of disk writes left after 1.6.3, about 2 MiB/s on a busy instance. Needs a ClickHouse restart; to debug ClickHouse itself, raise the level again in `docker/clickhouse-system-logs.xml`.


## [1.6.3] - 2026-11-09

### Security

- **Stronger account passwords**: a password set on registration, password change, password reset or from the admin user pages needs at least 12 characters and has to pass a strength check (zxcvbn, run on the server and in the browser, nothing sent anywhere). Common passwords, keyboard sequences, repeats and passwords built from the account's email or name are refused; a few unrelated words pass, and there are no uppercase or symbol rules. The forms show a strength meter with the reason a password is weak. Existing passwords keep working until they are changed. A weak `INITIAL_ADMIN_PASSWORD` still creates the first admin, with a warning in the logs.

### Added

- **`DEFAULT_ORG_RETENTION_DAYS`**: optional hosting setting for the retention new organizations start with. Unset keeps the 90 day default.
- **`CLICKHOUSE_INSERT_FLUSH_MS` and `CLICKHOUSE_TRACE_SUMMARY_FLUSH_MS`**: optional settings for the ClickHouse async insert flush windows (defaults 2000 and 10000 ms, see below). `CLICKHOUSE_DAILY_PARTITIONS=false` keeps existing ClickHouse tables on monthly partitions.

### Changed

- **New email design**: every email LogTide sends (alerts, errors, incidents, Sigma detections, monitors, project health, digests, invitations, email verification, password reset, status page notices, notification channel messages) now looks like the app: the status as a colored label with its word, the key number large, rule and service details as `key=value` lines, the app's violet button. Emails follow the reader's mail app theme: light by default, dark in apps that support it (Apple Mail, Outlook for Mac, iOS Mail). No web fonts or other outside resources are loaded beyond the logo. Account emails no longer link to notification settings and show the raw link under the button. Status page emails carry the page's name instead of the LogTide logo and use the page accent for the button when white text reads on it. Quota warnings and extension emails that send only text get the same HTML layout. Plain-text versions keep their content, with sentence-case headings like the HTML.

- **ClickHouse writes far less to disk**: on a hosted instance with about 3 GB of new data a day, ClickHouse was writing 300 to 500 GB a day, wearing out NVMe drives in months. Almost all of it was background rewrites:
  - Inserts now share a 2 second flush window instead of 200 ms, and trace summaries a 10 second one (they no longer wait for the flush, the spans they come from still do). Every flush is a new part, and every part costs merges that rewrite the data around it. Inserts also no longer carry the request id in `log_comment`: the server buffers async inserts per query and settings, so every request got its own part. Ingest of logs, spans and metrics answers up to about 2 seconds later; trace lists can show a new trace up to 10 seconds after its spans.
  - The logs and spans tables are partitioned by day instead of by month. Retention used to delete rows with a mutation that rewrote the whole month every night; now the max retention drops whole days and a shorter one rewrites only the day it deletes, and only when that day holds matching rows. Existing installs move their tables once, in the background after the upgrade, while the old tables keep serving reads and writes. The move needs about the size of the tables in free disk space; without it the tables stay monthly (with a warning in the logs) and retention keeps working, more expensively. Row deletes (retention, project purge) wait until the move is over.
  - The `proj_service_time` projection of logs and spans is removed: it was a full second copy of every row, doubling each write. Log counts use the per-minute volume projection instead, which is now actually created on ClickHouse 24.1 (the check for it read `system.projections`, which 24.1 does not have).
  - The compose files mount `docker/clickhouse-system-logs.xml` and `docker/clickhouse-profile.xml`: the query profiler and the `trace_log`, `metric_log`, `asynchronous_metric_log` and `asynchronous_insert_log` tables are off, `query_log` keeps 3 days (queries over 5 seconds only) and `part_log` 7, in daily partitions. These tables grew forever and their merges wrote as much as the LogTide tables. After the first start with the new files, the old copies can be dropped by hand: see the comment at the top of `clickhouse-system-logs.xml`.

### Fixed

- **Retention did not apply to everything**: on ClickHouse and MongoDB, logs of organizations with the longest retention in the instance were never deleted (the drop of old data ran on TimescaleDB only), and on every engine spans, trace summaries and metrics ignored the organization retention (TimescaleDB only had its fixed 30 and 90 day policies; ClickHouse and MongoDB kept them forever). The nightly retention now drops all signals older than the longest retention on every engine and deletes spans, traces and metrics of organizations with a shorter one. On an existing ClickHouse or MongoDB install the first run can delete a lot of old data.
- **Project purge left trace summaries behind on ClickHouse**: they are now deleted with the spans.
- **Notification channel emails could carry HTML from the event**: the title and message of an email channel notification went into the HTML unescaped. They are escaped now.


## [1.6.2] - 2026-11-05

### Security

- **Dependency updates**: Zod 4.6 replaces Zod 3 in the backend and shared packages (GHSA-mrhx-c7xc-m3w5: memory exhaustion validating a large array whose elements fail), plus fast-uri 3.1.9, Vite 6.4.5, minimatch 11 and postcss-selector-parser 6.1.5. API validation errors keep their status codes and `details` still lists the issues, but messages Zod generates itself read differently ("Required" is now "Invalid input: expected string, received undefined") and issues no longer carry `received`. Ids that are not RFC 9562 UUIDs keep being accepted as before.

### Added

- **Configurable host ports** (discussion #317): the compose files publish the frontend, backend, Postgres, Redis and syslog on `FRONTEND_PORT`, `BACKEND_PORT`, `DB_PORT`, `REDIS_PORT` and `SYSLOG_PORT` (same defaults as before), so a machine where those ports are taken needs only a few lines in `.env`. Containers keep their own ports inside the docker network. In these files `DB_PORT` and `REDIS_PORT` set only the published port: backend and worker still reach Postgres and Redis on 5432 and 6379.

### Fixed

- **"Failed to fetch" when the UI is opened from another machine** (discussion #317): `.env.example` said the API URL is auto-detected, but the compose files set `PUBLIC_API_URL` to `http://localhost:8080`, so the browser called its own machine unless the variable was set by hand. The compose default is now `auto`: the browser uses the host the UI was opened on with `BACKEND_PORT`, or relative URLs on ports 80 and 443. An explicit `PUBLIC_API_URL` works as before; left empty in `.env` it counts as unset and gives `auto`. `install.sh` no longer writes the old value into `.env`; an existing `.env` that has it keeps it, so remove that line to get auto-detection.
- **`database "<user>" does not exist` every 10 seconds in the Postgres log** (discussion #317): with `DB_USER` different from `DB_NAME`, the healthcheck tried a database named after the user. It was harmless, the check passed anyway. It now names the database.

## [1.6.1] - 2026-11-04

### Added

- **Traffic map from client IPs**: the geo map dashboard panel needed the fields a GeoIP pipeline step writes at ingestion, so projects without that step showed "No geo data" even though their logs carry the client IP. When those fields are missing, the panel now locates the most frequent client IPs of the time range (up to 10,000 distinct addresses) with the GeoLite2 database the server already uses for security enrichment, and sums them per country or per place. It works on existing logs, stores nothing and sends nothing outside the server. The IP is read from a metadata field such as `client_ip` (what the Nginx and Apache parsers write), `ip` or `remote_addr`, or from the field set in the new "Client IP field" panel setting (`ipField`); forwarded-for lists and `ip:port` values are understood. Private and unknown addresses are skipped, and the panel says where its locations come from.
- **Instance admin pages for extensions**: extensions can now add pages for instance administrators, next to the ones LogTide ships. On the backend, `api.auth.requireInstanceAdmin` guards a route for instance administrators (re-checked on every request, so an administrator who loses the role or is disabled is refused right away), `api.admin.audit()` records their actions in the audit log as `ext.admin_action` with the real administrator as actor, and `api.orgs.getMany()` looks up to 500 organizations at once. On the frontend, `adminNav` adds pages to the admin navigation and the command palette (administrators only), and `adminOrgPanels` adds sections to the admin organization page; admin pages live under `/dashboard/admin/ext/<name>/` and inherit the admin guard. The extension API stays at version 1, and an instance without extensions looks and behaves exactly as before. See [the extensions guide](https://logtide.dev/docs/extensions/).
- **Database and Redis as separate settings** (discussion #317): the backend and the worker accept `DB_HOST`, `DB_PORT` (default 5432), `DB_USER`, `DB_PASSWORD` and `DB_NAME`, and `REDIS_HOST`, `REDIS_PORT` (default 6379) and `REDIS_PASSWORD`, and build the connection URLs themselves with every part percent-encoded, so a password with `#`, `%`, `@`, `/`, `?` or `:` works as it is. Before, the compose files put `DB_PASSWORD` into `DATABASE_URL` unencoded, and such a password stopped the backend at start with `Cannot read properties of undefined (reading 'searchParams')`. `DATABASE_URL` and `REDIS_URL` are still supported and take precedence when set, for existing installs and managed databases; an empty value counts as unset. `DB_HOST` without `DB_USER` or `DB_NAME` stops the server at start with an error naming what is missing.

### Performance

- **Log volume on MongoDB from per-minute counts**: MongoDB has no incremental aggregate, and counting logs in its time-series collection unpacks every one of them (2.8 seconds for the histogram and 0.6 seconds for the count of 5 million logs). LogTide now keeps per-minute counts per project, level and service next to the logs collection (`logs_volume_minutes`, with `logs_volume_state` and `logs_volume_dirty`), filled by the worker every minute up to five minutes ago (`refreshLogVolume`; about 5 seconds for 5 million logs the first time, a few milliseconds after that). Histograms and counts of searches that filter only by project, level or service read them for those minutes: 71 ms and 61 ms. Logs written with an older timestamp and deletes (retention, project purge) mark the minutes they touch before writing, and those minutes are read from the logs until the next refresh has counted the finished write, so the numbers match the logs; several workers can refresh at once without double counting. Batches of logs newer than two minutes skip this bookkeeping. If the counts cannot be read, the logs are read as before.
- **Log volume on ClickHouse from a minute projection**: the logs table gets the aggregate projection `proj_minute_volume` (log count per minute, project, level and service), added and materialized in the background on the next start (2 seconds for 36 million logs; parts not yet materialized are read as logs meanwhile). Histograms and counts of searches that filter only by project, level or service read it for the whole minutes of the range and read the partial minutes at the edges as logs: 22 ms instead of 0.84 seconds and 12 ms instead of 0.42 seconds over 36 million logs. ClickHouse keeps the projection inside every part, so inserts, merges and retention deletes keep the numbers exact.
- **Log volume on TimescaleDB from a per-minute aggregate**: the histogram and the total of the Logs page scanned every log of the time range (6 seconds for the histogram and 2 seconds for the count of 5 million logs). A new continuous aggregate `logs_minute_stats` (migration 075, one row per minute, project, level and service) now answers the whole minutes of the last 30 days when the search filters only by project, level or service; the edge minutes, the newest minutes, anything older and any minute TimescaleDB still lists as changed since its last refresh (late logs, backfills, retention deletes) are read from the logs table, so the numbers are exactly the same as before. The same requests take 30 ms and 6 ms. Searches with text, metadata, host, trace or session filters work as before. The aggregate is filled in the background by its refresh policy (about 6 seconds for 5 million logs, once); until then requests cost what they did.
- **Log pages on MongoDB**: the logs collection is a time-series collection, where only a sort on `time` alone runs one bucket at a time; the log list sorted on time and id, which made MongoDB sort the whole time range for every page (about 5 seconds for 5 million logs, 10 seconds without a filter). Pages now read on a time-only sort and order logs sharing a timestamp by id in memory, with the same order and cursors as before: about 0.4 to 0.6 seconds.
- **Facets on big projects**: the facet sidebar of the Logs page (`GET /api/v1/logs/facets`) counted every log of the time range and read each metadata key from every row, so on large projects it took longer than the request could wait: over 30 seconds for 36 million logs on ClickHouse, 23 seconds for 5 million on TimescaleDB and over 60 seconds for 5 million on MongoDB. Facets are now counted over the newest matching logs, at most 100,000 of them, taken from the newest 2,000,000 logs of each project in the range; smaller ranges are still counted in full. The same requests now take about 0.5, 1.3 and 2 seconds. The response gains `sampleSize` (how many logs were counted) and the sidebar says "Top values of the newest N of M matching logs" when the facets cover only part of them. The affected services in the alert preview come from the same facets. In `@logtide/reservoir`, `facets()` accepts `sampleSize` and `scanLimit` (at most those defaults) and returns `sampleSize`.
- **Field discovery on big projects**: `GET /api/v1/logs/fields`, which picks the metadata keys shown as facets, sorted the metadata of the whole time range on ClickHouse (8 to 15 seconds for 36 million logs) and on MongoDB (5 seconds for 5 million) before keeping its 1,000 log sample. It now reads only the newest logs it samples, one project at a time: about 50 ms and 0.3 seconds.
- **Trace ingestion writes every trace summary of a request at once** (#309): `POST /v1/otlp/traces` wrote one trace summary per trace of the request, one awaited database round trip after the other. A request with spans of 500 traces took 206 seconds on ClickHouse (every summary waited for the async insert flush), 0.4 seconds on TimescaleDB and 0.5 seconds on MongoDB; it now takes 0.3, 0.08 and 0.1 seconds, with one multi-row upsert on TimescaleDB, one `bulkWrite` on MongoDB and one insert on ClickHouse. Collectors exporting large batches to ClickHouse no longer time out and retry. `@logtide/reservoir` gains `upsertTraces(traces)`; `upsertTrace` stays and does the same for one trace. Note that `RATE_LIMIT_MAX` (1,000 requests per minute per API key by default) also applies to `POST /v1/otlp/traces`: exporters that send one span per request (a simple span processor instead of the batch processor) are capped at about 16 spans per second.

### Fixed

- **Project health emails for projects that do not send all the time**: a project that sleeps at night, between batch runs or over the weekend opened a new "stopped sending data" issue for every pause, and every one of them sent an opened and a resolved notification (email, webhook, PagerDuty and in-app). A project that sends nothing for a while is not necessarily broken, so the "stopped sending data" check is now opt-in per project: turn it on in Project settings > Notifications ("Alert when this project stops sending data") for projects that should send data all the time, and it is a warning instead of critical. To know whether a service is up, use an uptime monitor (a heartbeat your app pings, or a log heartbeat on one service). On upgrade, projects whose silent threshold was changed from the default 60 minutes keep the check on (migration 077); on every other project it is off, and an open "stopped sending data" issue is resolved by the next health pass without a notification. The project page now shows a quiet project as "No recent data" instead of a passing "Receiving data". On top of that, any health check that opens again within 24 hours of its previous issue resolving is a recurrence: it is shown on the project page as usual but notified neither when it opens nor when it resolves, and a check that stayed quiet for more than 24 hours notifies again the next time it opens. The settings API gains `silentEnabled` (`PUT /api/v1/projects/:id/notification-settings` and the `settings` of `GET /api/v1/projects/:id/health`).
- **Newest data missing from TimescaleDB charts and counters**: the hourly and daily continuous aggregates were materialized-only and refreshed once an hour (hourly) or once a day (daily), one bucket behind. The metrics overview and the metric charts with a 1 hour or 1 day interval read only those aggregates, so metrics sent in the last one to three hours (up to two days for daily charts) did not show up there. The dashboard charts and counters read the aggregate before a cutoff (one hour or one day ago) and raw data after it, so the hours between the last refresh and the cutoff were missing from "Total logs today", the 24 hour log and detection charts and the top services (up to two hours, or most of a day for the top services). Migration 076 turns on real-time aggregation for every continuous aggregate (the rows not materialized yet are computed from the raw tables at query time) and refreshes them every 10 minutes (hourly) or every hour (daily), so that part stays small. The dashboard and the log search split aggregate and raw data at the start of the current UTC hour or day, so nothing is read twice. On a large install the first refresh after the upgrade materializes up to three days of data once in the background. After the upgrade these numbers go up on TimescaleDB installs: they now include the hours that were missing, so they are not comparable with what 1.6.0 showed.
- **Incidents created by hand or from grouped detections had no "created" entry in their history**: the incident timeline started with the first change instead of the creation. It now records who created the incident (no user for incidents grouped by the system). Incidents created before the upgrade keep their history as it is.
- **"Add facet" was unreadable with many metadata fields**: with more fields than the menu could fit, the rows shrank instead of scrolling and their text was cut in half. The rows keep their height and the list scrolls, and a filter at the top of the menu finds a field among hundreds.
- **Client IP behind a reverse proxy**: with the default `TRUST_PROXY=false`, every request that reached the backend through a proxy carried the proxy address (for example the Docker gateway `172.31.0.1`), so the audit log showed the same IP for everyone and all clients shared the login, registration and password reset rate limits. `TRUST_PROXY` now also accepts the number of proxies in front of the backend (`1` for one reverse proxy, `2` for Cloudflare in front of it) or a comma-separated list of proxy IPs and CIDRs; the client IP is then the address right before those proxies, so a client cannot fake it with its own `X-Forwarded-For`. `true` still trusts every hop, as before, and takes the left-most `X-Forwarded-For` entry, which the client controls. An invalid value stops the server at start with an error. Set it in your `.env` if LogTide runs behind a proxy (see `.env.example`).
- **Dropdowns outside the design system**: 47 dropdowns (metric aggregate/interval/service, trace and session filters, live tail size, monitor and status page forms, alert rule scope and renotify, SIEM filters, audit and delivery logs, PII masking scope, admin filters, invite role and others) were plain browser `<select>` elements, so they opened the operating system menu instead of the app's own, ignoring the theme and dark mode. They now use the same Select component as the rest of the app, with the same keyboard navigation.
- **Traefik overlay did not start**: `docker/docker-compose.traefik.yml` failed with `container_name '' does not match pattern` on current Docker Compose versions, and past that Traefik 3.2 cannot talk to Docker Engine 29 (which dropped the older API versions), so it found no service and answered 404 to everything. Its `ports: []` also left the backend and frontend published on their own ports next to Traefik, and Traefik was not on the network of the services it routes to. The overlay now uses `!reset` (Docker Compose 2.24 or newer), Traefik 3.6 and the LogTide network, and sets `TRUST_PROXY: "1"` instead of `"true"`, so the client IP is the one Traefik saw rather than whatever the client put in its own `X-Forwarded-For`. Use `2` there when Cloudflare or another proxy sits in front of Traefik. Checked with two backends and two workers behind it.
- **Alert rule errors showed only the status code**: saving an alert rule the server rejected showed "HTTP 400" instead of the reason (the alerts client read `message`, the server sends `error`).
- **PostgreSQL shared memory in the Docker Compose files**: Docker gives containers 64 MB of `/dev/shm`, which is too little for parallel queries and `VACUUM` on large TimescaleDB tables (`could not resize shared memory segment ... No space left on device`), so they failed or ran without parallel workers. The `postgres` service of every compose file now sets `shm_size: 1gb` (an upper bound, not memory reserved up front). Existing installs pick it up when the container is recreated (`docker compose up -d`).
- **ClickHouse trace summaries were wrong with the async buffer** (#309): the ClickHouse engine recomputed a trace's span count, time range and error flag from the spans table, but with `RESERVOIR_BUFFER_ENABLED=true` the spans of the request are usually still in the buffer at that point, so traces showed too few spans and a too short duration. The summary no longer reads the spans table on any engine: each request writes the summary of the spans it carried and the engine merges them, so the result does not depend on when the spans land.
- **Late spans cleared the root operation of a trace on MongoDB and ClickHouse**: a request that did not carry the root span (for example a child span exported after the root) overwrote the trace's root service and operation with empty values, so the trace list showed no operation for it. They are now kept once known, as TimescaleDB already did. Traces affected before the upgrade keep their missing values.
- **BullMQ workers now apply job retention too**: BullMQ falls back to the worker's `removeOnComplete` / `removeOnFail` for jobs that carry none of their own, and the workers had none, so such a job was kept in Redis forever. Workers now use the same retention as the queues (keep 100 completed jobs for 1 hour, 50 failed jobs for 24 hours). Jobs added through LogTide already carried this since 1.0.3; this covers the remaining paths.

### Changed

- **ClickHouse traces table migration (runs once on start)**: on ClickHouse the `traces` table moves from `ReplacingMergeTree` to `AggregatingMergeTree`, which merges the partial summaries of a trace. The first start of 1.6.1 copies the existing table into the new layout, checks that the trace and span totals match, swaps the tables and keeps the previous one as `traces_backup_<timestamp>`; drop it once you are happy with the upgrade. In our tests 20 million traces took about 10 seconds and 300 MiB of ClickHouse memory; the copy needs free disk for a second copy of the table. TimescaleDB and MongoDB need no migration. Before upgrading a ClickHouse install, stop every backend and worker of the older version: they keep writing to the old table, which makes the check fail and the migration stop without changing anything until they are gone. When the backend and the worker start together, one of them migrates and the others wait for it (at most 30 minutes). If the process that migrates dies, the next start finishes a swap that was already under way; if it died during the copy, the others refuse to start with an error naming it instead of copying the table twice. The traces table is unchanged in that case: check that no LogTide process is still running the migration, run `DROP TABLE traces_migration_lock` and start again. To go back to 1.6.0, run `RENAME TABLE traces TO traces_1_6_1, traces_backup_<timestamp> TO traces` with LogTide stopped; traces written after the upgrade are then only in `traces_1_6_1`.
- **Docker Compose files**: the backend and worker environment, the same in both, is now one shared `x-backend-env` block, so the two cannot drift apart. Both services get the database and Redis as separate settings (see Added) instead of a `DATABASE_URL` built in the compose file, and the `redis` service gets its password through the environment instead of its command line, so a Redis password with spaces, `#`, `;` or `&` works too. Nothing changes in `.env`. If you edited the compose file to point at an external database, set `DATABASE_URL` (or `DB_HOST`) in the `x-backend-env` block. `install.sh` no longer writes a `DATABASE_URL` line, which the compose file never read.

## [1.6.0] - 2026-10-31

### Added

- **Extension system**: operators can load ES modules with `LOGTIDE_EXTENSIONS` that add routes under `/api/v1/ext/<name>`, their own Postgres schema with SQL migrations, background jobs and crons, mail, entitlement and retention access, public config in `GET /api/v1/auth/config`, and frontend settings pages through a build-time registry. See `https://logtide.dev/docs/extensions/`.
- **Log query language**: one search syntax on every storage engine (TimescaleDB, ClickHouse and MongoDB): words, `"exact phrases"`, `-exclusions`, `OR` between terms, and field filters such as `service:api`, `-level:debug`, `level:(error OR critical)`, `env:(prod OR staging)`, `user.id:*`, `-host:web-1` and `path:*admin*`. `level`, `service`, `host`, `trace`, `session` and `span` are built-in fields; every other key filters on log metadata, including nested keys like `user.id`. Pasted log lines, times, URLs and IP addresses are searched as plain text, and real mistakes (an unclosed quote or parenthesis, a misplaced `OR`) are reported at the exact position (`400` with `position` on the API). `GET /api/v1/logs` parses `q` with it by default, and live tail over WebSocket and SSE accepts the full query and filters on the server.
- **Logs explorer**: the search bar highlights the query as you type, shows inline errors, autocompletes fields and values and has a syntax help popover. A volume histogram stacked by level lets you drag to zoom the time range or click a bar to narrow to that bucket. A facet sidebar shows Level, Service, Host and up to eight metadata keys with value counts, include and exclude, and keys you can pin per project. The details panel shows metadata as a key/value tree where every value can be filtered, excluded, added as a column or copied, and trace and session ids link to their pages. Built-in columns can be hidden and reordered, "Copy link" works for the current view and for each log (opening a log link centres the list on it), and "Create alert" opens the alert builder pre-filled with the current project and query. Live tail can be paused and resumed, pauses by itself when you scroll away from the newest logs (with an "N new logs" button) and shows its connection state. Log context loads 25 more logs in either direction with "Same service" and "Same host" toggles, and correlated events use a 15 minute, 1 hour or 6 hour window.
- **Saved searches**: save, rename, update and delete log searches, private or shared with the organization, plus recent searches that remember the query, projects, time range and view. New capability `saved_searches.max_per_org` (unlimited by default). Migration 063.
- **Logs API**: `GET /api/v1/logs/count`, `GET /api/v1/logs/histogram` (log volume by level, automatic bucket size or an explicit `bucketSeconds`, at most 1,000 buckets), `GET /api/v1/logs/facets` (top values with counts) and `GET /api/v1/logs/fields` (metadata keys seen in recent logs). Log responses (list, single log, context, live tail) now include `hostname`, `spanId` and `sessionId`.
- **Time range and project scope**: a shared scope bar on the explore pages offers ten time range presets (15 minutes to 30 days) and a custom range with calendar and typed start and end times, shows the time zone next to the range, and remembers your last project and time range per browser. Project and time window are carried in the page URL (`project=all` means every project), so a shared link opens with the same scope. One shared formatter applies your time zone and 12/24 hour preferences everywhere.
- **Traces and APM**: an operations table per service (requests, error rate, p50, p95, p99, throughput) where a click filters the trace list, a latency histogram with drag-to-filter on duration, attribute filters with `key:value` clauses, sortable start time and duration, and a p95 latency card. Trace detail keeps a span side panel next to the waterfall (attributes, resource attributes, events, exception stack traces, an inline Logs tab), links error spans to their error group and offers "Filter traces by this" on any attribute. The service map links nodes to Logs, Errors and Traces and exports PNG. API: `GET /api/v1/traces/operations`, `GET /api/v1/traces/latency-histogram`, `operation`, `attr`, `sortBy` and `sortOrder` on `GET /api/v1/traces`, and `p95_duration_ms` on `GET /api/v1/traces/stats`.
- **Error triage**: the Errors page filters by project and time range, sorts by last seen, first seen or event count, shows a trend sparkline per error and defaults to open errors. Errors can be assigned to a member and resolved, reopened, ignored or assigned in bulk; an error can be ignored forever, until a date or until N more events, and reopens on its next occurrence after that with an "Escalating" notification. An error that recurs after being resolved reopens with a "Regressed" badge. The detail page shows the latest event with Older and Newer navigation, its breadcrumbs, links to the trace, the surrounding logs and the session, and who resolved it and when. API: `PATCH /api/v1/error-groups/:id`, `POST /api/v1/error-groups/bulk`, `GET /api/v1/error-groups/trends`, `GET /api/v1/error-groups/:id/events` and `GET /api/v1/error-groups/by-trace/:traceId`; `GET /api/v1/error-groups` accepts several projects, `from`, `to`, `sort` and `assignedTo`. Migration 064.
- **Web vitals, Metrics explorer and Sessions**: a Web vitals page with p75 for LCP, INP, CLS, FCP and TTFB, the good / needs improvement / poor split and a per-route breakdown for the top 20 routes, computed from a bounded sample of 10,000 records with the sample count shown. The Metrics explorer gets a one-row query builder with where filters, group by (up to 2 labels), rate for counters, p50/p95/p99, automatic interval, units and "Add to dashboard", with its state in the URL. Sessions is a top-level page with time range, browser, device, entry URL and user columns when your SDK sends them, and the session detail links traces, error groups and logs.
- **Dashboards**: dashboards can be duplicated and renamed, created from the Service health, Errors overview, Web vitals and Security overview templates, and shared by link (`?id=` and `?range=`). Every panel form has a project selector and suggests metric names, services and metadata keys as you type, metric charts group by up to two labels, and panels link to Logs and Traces with their own scope and time window. New `POST /api/v1/custom-dashboards/:id/panels` appends a panel.
- **Incidents inbox**: one list for alerts, uptime outages, security detections and manual incidents, with status, severity, source, project and assignee, bulk acknowledge, resolve and assign, and live updates. Incident detail has a single timeline of events, comments and history plus source-specific panels. The API is `GET /api/v1/incidents` (filters for status, source, severity, assignee `me` / `unassigned` / anyone, several projects and detection rule; sorting by last event, created time or severity), with detail (including the alert triggers or monitor checks behind an incident), comments, history and bulk actions. Incidents record who acknowledged and who resolved them and when the last event happened, and the live stream at `/api/v1/siem/events` covers every source and accepts a `source` filter. Migration 062 generalizes the incidents table.
- **Alert rule state and snooze**: alert rules show whether they are Firing, OK, Snoozed or Disabled, when they last triggered and were last evaluated, who will be notified and their triggers in the last 24 hours (`GET /api/v1/alerts` returns `state`, `lastTriggeredAt`, `lastEvaluatedAt`, `lastNotifiedAt`, `snoozedUntil`, `renotifyMinutes`, `query` and `triggersLast24h`). `POST /api/v1/alerts/:id/snooze { until }` mutes a rule for up to 365 days and `DELETE` ends the snooze; the UI offers 1 hour, 4 hours, 24 hours or a date. A snoozed rule keeps evaluating but sends no triggers or re-notifications, and if it is still firing when the snooze ends you get one notification. Migration 065.
- **Alert query and scope**: threshold rules accept a `query` in the logs query language (combined with the rule's levels, service and metadata filters; invalid queries are rejected with `400 { error, position }`), an explicit scope (all projects or one project) and `renotifyMinutes` (5 to 1,440) to repeat the notification while the rule keeps firing. The alert preview accepts `query` and `metadataFilters`, and `/dashboard/alerts?create=1` opens the builder pre-filled with project, query, levels, service and name.
- **`alert.resolved` webhook event and alert incidents**: sent to the rule's webhook destinations when a firing rule returns to OK. `alert.triggered` payloads also carry `alert_rule_id`, `renotify`, `firing_since` and `incident_id`. A rule that starts firing opens an incident (or updates its open one) and the incident resolves when the rule recovers, is disabled or is deleted; at most one active incident exists per rule or monitor, and these incidents send no extra "incident created" notification.
- **Slack, Microsoft Teams and PagerDuty destinations**: native message formats for Slack, Teams (incoming webhooks and Power Automate Workflows) and PagerDuty (a trigger when an alert fires or an error is new, regressed or escalating, a resolve when it recovers; migration 067). Destinations can be tested before saving, and Settings > Notifications groups Destinations, Routing, Digests and Delivery log. Rule forms show a "Will notify" line before you save, backed by the read-only `GET /api/v1/notification-routing/preview`, and a routing overview lists the rules that override the default destinations.
- **Detection rules management**: a rules table with search, filters (severity, tactic, source, enabled), bulk enable, disable and delete, hits in the last 7 days and last fired time, and a rule page with YAML, recent matches, destinations and editing for custom rules. Rules can be previewed on the last 24 hours or 7 days of logs (at most the 50,000 most recent logs) and imported from YAML in Security > Detection rules. Rule exceptions stop known-good matches from creating detections and notifications, with optional expiry and a per-rule limit capability `sigma.exceptions.max_per_rule` (migration 066).
- **Uptime monitors**: SSL certificate monitors (warn when fewer than N days remain, default 14) and DNS record monitors (A, AAAA, CNAME, MX, TXT with an optional expected value). The monitor form covers HTTP method, expected status, headers and body checks, severity, per-monitor destinations with a "Will notify" summary, and a public display name and group. The monitor detail page has Edit, a response time chart, an outages list and uptime for 24 hours, 7, 30 and 90 days. A monitor going down opens an incident and resolves it on recovery when "Resolve the incident automatically on recovery" is on. Migration 068.
- **Status page**: logo, title, description and accent colour, grouped components with public display names and order, optional monitor type labels, 90 days of history, and status updates and scheduled maintenance that list the components they affect. Email subscriptions use double opt-in and one-click unsubscribe (available when SMTP is configured; at most 3 confirmation emails per address per 24 hours and 200 pending addresses per page), with a per-organization subscriber limit `status_page.subscribers.max` that counts only confirmed subscribers. Changes to the status page configuration, components and subscribers are recorded in the audit log. Migrations 069 and 072.
- **Onboarding and sign-in**: forgot password (a reset link from the sign-in page when email is configured; links work once for 1 hour and a reset signs you out of all devices; migration 070), onboarding that resumes where you left off, and a Connect step with ready-to-copy setup for Node.js, Python, Go, Ruby, PHP, Java / Kotlin, .NET, Browser JS, OpenTelemetry, Fluent Bit and cURL built from your real API address. LogTide waits for the first log, trace, metric or error and shows troubleshooting tips if nothing arrives after a minute. Project settings has a Connect section with endpoints, DSN and snippets, API keys created from this release show a prefix (for example `lp_ab12cd...`, migration 071), and `GET /api/v1/projects/last-events` reports each project's latest event time.
- **Settings and members**: Settings is organized into Account, Organization, Data, Notifications and Projects groups, every page says who its settings apply to, and account settings (Profile, Preferences, Security) live there. The Members page explains what owners, admins and members can do, and owners can transfer ownership to another member (the previous owner becomes an admin, recorded in the audit log; the new owner must be under `MAX_ORGANIZATIONS_PER_USER` when it is set). Admins and owners see a banner when the organization is over a usage limit or blocked. PII masking rules can be scoped to a single project from the UI, and pipeline preview can load one of the 20 most recent logs of a project.
- **Navigation and shell**: the command palette searches projects, dashboards, monitors, alert rules, saved searches and settings pages, "Open trace" jumps straight to the trace, and keyboard shortcuts cover every sidebar page (`g d`, `g l`, `g t`, `g m`, `g e`, `g s`, `g w`, `g i`, `g a`, `g u`, `g r`, `g p`; `?` lists what is available). Project cards show when the last event arrived (or "Waiting for data" with a Connect button), project pages have a breadcrumb and quick links to that project's pages, and the header organization name is a switcher breadcrumb ("Organization / Project"). The app shows a loading skeleton while it starts and an error screen with Retry and "Copy error details".
- **Projects table**: the Projects page is a table with health, log volume, error rate and open incidents per project, and a banner warns owners and admins when a usage quota is close to its limit.
- **Project page**: each project has a health header, summary tiles, a side navigation and new Health and Notifications sections (health issues with mute, the silent-project threshold and which destinations are told about health problems).
- **Project health checks**: LogTide watches every project for a project that stopped sending data, records rejected by PII masking, logs, spans and metrics with out-of-range timestamps, and data sent with a revoked API key. An issue is notified when it opens and when it resolves through notification routing (new `project_health` event type, webhook events `project.health.opened` and `project.health.resolved`, and an in-app notification). Data pages (Logs, Metrics, Traces, Errors) show a banner when the projects in scope have open health issues. Upgrading does not flood your inbox: problems that already exist when the checks first run are shown in the app but not notified, and a project that was already idle shows as Inactive instead of alerting; it alerts if it resumes sending and then stops again.
- **Instance admin rework**: All organizations, All users and All projects are sortable tables (server-side `sort` and `order` on `GET /api/v1/admin/users`, `/organizations` and `/projects`) with filters (role and status for users, organization and deleted state for projects), debounced search kept in the URL, owner and organization counts, and links between organizations, users and projects. Organization, user and project pages follow the new project page layout (summary tiles, sections, danger zone), entitlements show readable labels, whether each value is a default or an override, and a per-key reset (`DELETE /api/v1/admin/organizations/:id/entitlements/:capability`). Instance overview, usage and system health state the time window of every number, load each card independently and keep their data on screen while refreshing; settings save per section; auth providers show their URLs, a labelled enabled switch and a Test connection button. New `GET /api/v1/admin/projects/summary` gives instance-wide project totals.
- **Shared design system**: Inter and JetBrains Mono are bundled so the app looks the same offline and in air-gapped installs, and shared page header, empty state, confirm dialog, data table, pagination, key value table, copy button, avatar and severity badge components are used across pages.
- **ClickHouse and MongoDB feature parity**: log volume histograms, facet counts, metadata field discovery, session lists, per-operation latency stats and latency histograms, span search by span or resource attributes and by duration, and trace search by operation or attributes now work on TimescaleDB, ClickHouse and MongoDB with the same results (a conformance suite pins the shared behaviour). TimescaleDB standalone installs (the reservoir package without the LogTide backend) now get the `session_id` column, the spans hypertable and the traces table on first start.

### Changed

- **Alert notifications follow the rule state**: a threshold rule now notifies once when it starts firing, again every `renotifyMinutes` while it keeps firing (never, if unset) and sends `alert.resolved` when it recovers. Before, a rule notified on every one-minute evaluation that found enough new logs, so a sustained problem produced a notification per minute. Threshold rules now count all matching logs in the last `time_window` minutes on every run instead of only the logs since the last trigger, so the same rule can see a higher count than before. Rate-of-change rules keep their cooldown behaviour and also get state, incidents and `alert.resolved`. Alert history, digests and the dashboard alert counts now show one entry per notification. Migration 065 starts a rule as `firing` when it has alert history inside its window (all others start `ok`), so a rule that notified shortly before the upgrade does not notify again right after it; such a rule notifies again only after it resolves and fires again.
- **Snoozed rules still send resolve events**: while a rule is snoozed, triggers and re-notifications are suppressed, but `alert.resolved`, the PagerDuty resolve and the incident resolve are still sent. Disabling or deleting a firing rule sends the resolve as well.
- **Status page settings on projects are admin-only**: `PUT /api/v1/projects/:id` answers `403` to non-admin members when the body sets `statusPageVisibility`, `statusPagePassword` or `slug`; renaming a project and the other fields stay allowed.
- **Members get read-only pages for PII masking, pipelines and digests**: only organization owners and admins can change PII masking rules, log pipelines and identifier extraction patterns, and members see those pages, the pipelines (with a View button) and the digests read-only. Members also no longer see destination webhook URLs (which embed Slack and Discord tokens), and the status page settings are read-only for them.
- **Admins can no longer invite admins**: inviting someone with the admin role is now limited to the organization owner, matching the existing rule that only owners promote members to admin (`403` "Only the organization owner can invite admins"). Admins can still invite members, and owners can promote them afterwards.
- **`organizationId` is required on PII masking and identifier extraction routes**: `/api/v1/pii-masking` and the organization-scoped `/api/v1/patterns` routes answer `400` when `organizationId` is missing, instead of silently using the user's first organization. The settings pages send the current organization; API scripts that called these routes without it must add it.
- **Incidents are one inbox**: alerts, uptime outages, security detections and manual incidents share a single list and API. `/api/v1/siem/incidents` is now an alias of `/api/v1/incidents` and returns incidents of every source (add `source=sigma` for the previous result set), security incidents moved from Security to Incidents, and the status "Investigating" is shown as "Acknowledged" (stored values are unchanged). "False positive" can only be set on security incidents, assigning an incident to or filtering by someone outside the organization is rejected, and admin stats count open incidents of every source.
- **Project Overview and Alerts tabs removed**: the project Overview and Alerts tabs are gone, their content now lives on the project page and the Alerts page filtered by project. Old URLs redirect.
- **Renamed routes keep working**: `/dashboard/search` is now `/dashboard/logs`, `/dashboard/monitoring` is `/dashboard/uptime`, `/dashboard/projects/:id/sessions` is `/dashboard/sessions?project=:id`, `/dashboard/projects/:id/performance` is `/dashboard/web-vitals?project=:id`, `/dashboard/security/incidents` is `/dashboard/incidents` (`?source=sigma` on the list), and `/dashboard/account` and the old settings URLs lead to the new Settings pages. Old links, bookmarks and notification emails redirect with their filters and query strings intact.
- **Renamed concepts**: Monitoring is now Uptime and its "Incidents" tab is "Status updates"; channels are Destinations, Webhook deliveries is the Delivery log, webhook receivers are Inbound webhooks, email digests live under Notifications, patterns are Identifier extraction, and the "Time series" dashboard panel is "Log volume" (existing dashboards are unaffected). The security dashboard is now Security overview with project and time scope, working drill-downs and setup empty states, and instance admin pages are labelled Instance overview, Instance usage, Instance settings, All organizations, All projects and All users.
- **Sidebar and shortcuts**: the sidebar is organized into Explore, Monitor, Security and Manage. Shortcuts changed: `g s` opens Sessions (was Logs, use `g l`), `g e` opens Errors (was Security) and `g r` opens Security (was Errors), `g u` opens Uptime (was `g o`). Switching organization takes you to the matching list page, creating an organization lands on "Create your first project", project delete moved to the project's Settings, and the project Performance and Sessions tabs are replaced by links to the Web vitals and Sessions pages.
- **Notification fallback**: when no destination resolves for an event of any type (alerts and security detections included), the organization owners and admins are emailed if SMTP is configured. Previously the audience depended on the event type, severity and role, and alerts and detections sent no email. A destination that is not email (a Slack default, for example) no longer also emails members; to notify every member, add an email destination in Routing. Alert rules no longer need a destination: with none they use the organization's default destinations for alerts, and detection rules now use their own destinations and the Security detections default (neither was read before).
- **Teams and Logic Apps webhooks**: generic webhook destinations that point at Power Automate Workflows or Azure Logic Apps URLs (`*.logic.azure.com/workflows/...`, `*.api.powerplatform.com/...`) now receive a Teams Adaptive Card instead of the raw event envelope, because these URLs cannot be told apart from Teams flows. If such a destination feeds a flow that parses the envelope, send to it through a URL on another host. Slack webhook URLs receive a Slack message instead of the raw payload.
- **Log search behaviour**: `q` is parsed with the query language and the "Full-text / Substring" selector is gone (send `searchMode=substring` to keep plain substring matching, or wrap text in quotes). Words match whole words case-insensitively on every engine, TimescaleDB also matches English word variants (`connection` finds `connections`), and quoted phrases match anywhere in the message. Every filter is part of the query, so shared links, saved searches, export and live tail carry the same filters; older links with `service`, `level`, `traceId`, `sessionId`, `logId` or substring mode keep working. Results load as you scroll, 50 at a time, from a window frozen at query time ("Results as of ..." with Refresh) instead of numbered pages, and `/api/v1/logs/context` accepts `before` and `after` from 0 to 100 (was 1 to 50).
- **Metadata filters match the same way on every engine**: nested keys resolve (`user.id` finds `{"user": {"id": 42}}`), a dotted key matches the exact key first and then the nested path (this also reaches OpenTelemetry resource attributes such as `resource.service.name`), numbers and booleans match by their text (`status:500`, `ok:false`), and excluding a value keeps logs that do not have the field. Arrays and objects have no text: `contains` never matches their JSON, equality no longer matches their JSON text on TimescaleDB, and paths never index into arrays (`errors.0.code` no longer resolves, including in display columns and CSV export). Existing alert rules with `metadata_filters` follow the same rules and may start or stop matching; review rules that filtered on dotted keys, numbers or arrays after upgrading.
- **Top values dashboard panels**: top-N and distinct panels on metadata fields resolve literal dotted keys and nested paths on every engine and count numbers by their text. Numeric values now appear on ClickHouse, and array and object values are dropped on TimescaleDB and MongoDB. The Web vitals dashboard template works on MongoDB.
- **Engine-specific search changes**: on MongoDB free-text search now requires every word (it used to match any) and matches whole words without English stemming; on ClickHouse words match whole words only (underscores and non-English letters included) and phrases match case-insensitively for every alphabet; on TimescaleDB searching for common words such as "down" or "not", words inside hostnames, URLs and file paths, and words with underscores finds the matching logs, and searching `user` no longer matches `user_id`. Log analytics reads (count, histogram, facets, field discovery) stop after 30 seconds on ClickHouse and MongoDB, as they already did on TimescaleDB.
- **MongoDB 5.2 or later required**: the new log analytics, trace matching and filters on dotted or nested metadata keys need MongoDB 5.2 or later (the bundled image runs 7.0, which is recommended). On versions older than 7.0, per-operation latency percentiles are approximated from latency buckets.
- **Log counts, histogram and facets are capped at 31 days**: the log explorer count, histogram and facets endpoints answer `400` for a time range longer than 31 days (the longest preset of the time picker), and a query that exceeds the storage engine time limit now answers `503` "query took too long" instead of a server error. New optional environment variable `ANALYTICS_TIMEOUT_MS` overrides that time limit on ClickHouse and MongoDB (unset keeps 30 seconds, `0` disables it).
- **New migrations and indexes**: this release adds migrations 062 to 074 (incidents generalization, saved searches, error triage, alert rule lifecycle, rule exceptions, PagerDuty destinations, monitor SSL/DNS and display fields, status page configuration and subscribers, password reset tokens, API key prefix and onboarding state, subscriber confirmation counters, project health checks and their rollout), applied automatically on start. Some of them rewrite existing rows (incidents, alert rules, Sigma rules), so take a database backup before upgrading: going back to 1.5.x on the same database is not supported. ClickHouse gets the lowercase message index `idx_message_lower_ngram` and MongoDB the spans index `idx_span_operation_time` on the next start, without rewriting existing data (the ClickHouse index covers logs written after the upgrade).
- **Uptime monitors**: HTTP monitors without an expected status now pass on any 2xx response instead of only 200. DNS monitors follow the existing `MONITOR_ALLOW_PRIVATE_TARGETS` switch (default `false`): single-label and internal names are refused when the monitor is created, and A/AAAA answers in private ranges are reported as blocked and never stored, so self-hosted installs that monitor internal DNS must set it to `true`.
- **Errors and detections**: regression and escalation notifications are no longer held back by the 15 minute error notification throttle, and the error list is titled "Errors" without error group cards. Sigma detection notifications are limited to one per rule every 5 minutes per worker process (detections are still recorded).
- **Traces**: the "Avg duration" card is replaced by p95 latency, the service filter is a single select, trace to logs links open the Logs explorer with the trace time window (5 minutes either side), and inline span previews in the trace list are replaced by the side panel. Traces keep project, time range and filters in the URL.
- **Onboarding and projects**: onboarding is four short steps (verify email when required, workspace, connect, done) with organization and first project created on one screen, sign-up no longer asks you to confirm the password, and project settings are organized as General, Connect, API keys, Inbound webhooks and Danger zone. Deleting a project says what happens (it moves to the trash for 30 days and can be restored) and asks you to type the project name.
- **Design and wording**: severity, log level and status colours use one palette (medium amber, high red, critical purple) in badges and charts, highlighted menu items are visible in light mode, cards lift from the page background in dark mode and purple text is readable in dark mode. Destructive actions ask for confirmation in a red dialog (organization and account deletion require typing the name), alert notification titles and email subjects use sentence case with thousands separators, and self-hosted Usage pages say "This instance has no limits".
- **CSV export**: values starting with `=`, `+`, `-`, `@`, tab or carriage return get a leading `'` so spreadsheets do not run them as formulas (JSON and NDJSON stay raw), and the CSV now includes project, host, session and your custom columns.
- **Sessions API**: the sessions list uses cursor pagination and no longer reports a total, and it now works on ClickHouse and MongoDB (it only worked on TimescaleDB).
- **Instance admin**: deleting a project from the instance admin is a soft delete like the project settings delete (it used to remove the row immediately), soft-deleted projects are left out of every admin count and list unless the `deleted` filter asks for them, project log counts in the admin are labelled and computed over the last 30 days, and invalid `page`, `limit`, `sort` or filter values on admin lists return `400`.

### Removed

- **In-app billing proxy and Billing page**, `LOGTIDE_BILLING_API_URL` and `LOGTIDE_BILLING_API_TOKEN`. Both variables are ignored with a startup warning, and `billingEnabled` is no longer in `GET /api/v1/auth/config`.

### Fixed

- **Log export ignored filters**: export now uses exactly the active query and scope; metadata filters and search mode used to be ignored.
- **Live tail**: it reconnects after a dropped connection (up to five attempts, then a Reconnect button) instead of showing "Live" on a dead stream, streams only matching logs when the query has metadata conditions (it used to stream every log), and `?live=true` links start it.
- **Logs error and empty states**: a failed search shows an error with Retry instead of the "start sending logs" screen, which now appears only when the selected projects have never received a log.
- **Error detail showed the first occurrence**: the error detail page claimed to show the most recent occurrence but showed the first one, "View error group" in the exception dialog opens the group instead of an unfiltered list, and reopening or ignoring an error no longer records the acting user as its resolver.
- **Sessions list**: it crashed on every row (undefined `formatTime`), and the sessions count ignored the errors filter so pagination was wrong.
- **Trace navigation**: opening a trace from the command palette or an old `?traceId=` link now opens the trace, trace detail reloads when navigating between traces, stale list responses no longer overwrite newer ones, the service map layout no longer reshuffles on reload and its PNG export works.
- **Metrics explorer** ignored group by and the header service selector, and now reloads when the project or time range changes.
- **Engine search bugs**: span search now filters by operation name on every engine (the filter was ignored); MongoDB free-text search works when the logs collection is a time-series collection; MongoDB metadata keys that contain dots (such as OpenTelemetry `http.status_code`) now match, and the hostname filter of top-value panels (geo map) is applied; ClickHouse metadata filters and facets match numbers and booleans; TimescaleDB log counts filtered by session honour the filter and `-key:*` keeps logs stored without any metadata.
- **Incident fixes**: history shows the user who made a change instead of the assignee or an unrelated administrator, reopening a resolved incident clears its resolution time, unassigning works, updating an unknown incident returns 404 instead of a server error, and the Security overview counts only security incidents. The live security stream no longer re-sends the newest detection every two seconds and no longer misses updates to older incidents.
- **Alert fixes**: one alert rule that fails to evaluate no longer stops the other rules from notifying in the same run, "Show matched logs" uses all of the rule's criteria, alert history times follow your display preferences, and the documented `time_window` of `alert.triggered` is in minutes (it was documented as seconds).
- **Destination secrets**: editing a destination without retyping its secret no longer removes it, a stored secret is only reused when the URL stays on the same origin, and bearer tokens, passwords and routing keys are no longer returned by the API. Webhook URLs are hidden from the delivery log for non-admin members and the Retry button appears only for deliveries that can be retried.
- **Uptime fixes**: recovery notifications are no longer sent for monitors that never reached their failure threshold, monitor detail no longer shows another monitor's data after switching quickly, and the status page no longer labels a shorter history as "45d ago".
- **Onboarding fixes**: the Fluent Bit snippet matches your host, port and TLS, the cURL example in the API key dialog sends a valid request, API key DSNs use the scheme and port of your install, the Python snippet imports the real package (`logtide_sdk`), and onboarding no longer exits for good after a reload or fails with an unverified email.
- **Dashboards and projects**: deleting or renaming a dashboard no longer reports success when the request failed, the project overview "Recent errors" opens the Errors page, and a remembered project from another organization no longer sticks after switching organizations.
- **Layout and polish**: the mobile menu drawer animates, the organization name no longer overflows the header, the notifications panel fits small screens, and severity colours match across pages in light and dark mode.
- **Instance admin fixes**: editing an OIDC or LDAP provider no longer replaces its client secret or bind password with the masked placeholder (which broke sign-in) or forces auto-registration on; saving one entitlement no longer turns every inherited default into an override; an admin can no longer disable their own account, and the last active admin can no longer be disabled or demoted (`409`); admin pages show the server's error message; unknown users, organizations and projects return `404` and malformed ids `400` instead of `500`; `%` and `_` in admin searches are matched literally; active sessions count only unexpired sessions; the settings page keeps a default user outside the first 100 users and refuses auth-free mode without one; deleting an organization now clears its API key, project and capability caches.

### Security

- **Regular expression denial of service in Sigma rules**: a Sigma rule using the `re` modifier with a catastrophic pattern could stall the matcher, both when previewing a rule and when matching incoming logs in the worker. Patterns now run behind a 100 ms deadline in a worker thread; a pattern that exceeds it is disabled and never matches again, and patterns over 512 characters are refused. Rule previews also stop at their time limit inside a single page of logs.
- **Database password in migration logs**: the migration step printed `DATABASE_URL` with the password in clear text at every backend start; it is no longer logged, and the masked URL printed by the backend hides any password. An unparsable `DATABASE_URL` (for example a password with an unencoded `#` or `%`) now fails at startup with a message that explains it instead of `Cannot read properties of undefined (reading 'searchParams')`.
- **Auth provider secrets in admin responses**: creating or updating an auth provider returned the stored client secret or bind password in the response; it is now masked like the provider list.
- **Docker images and CI moved from Node.js 20 to Node.js 24** (issue #315): both stages of the backend and frontend images were built `FROM node:20-alpine`, so published images (1.5.0 included) run Node 20.20.2. Node 20 reached end of life on 2026-04-30 and gets no further security releases; the October 2026 Node.js security release (22.23.4, 24.22.1, 26.12.1), which fixes a Brotli decoder out-of-bounds write (CVE-2026-111497) and two TLS certificate hostname verification bypasses (CVE-2026-105483, CVE-2026-106069) among others, has no Node 20 fix. The images now build and run on `node:24-alpine` (LTS, supported until 2028-04-30), and CI and the image publishing workflow test and build on Node 24. Native dependencies (`bcrypt`, `msgpackr-extract`) use Node-API and rebuild unchanged. `engines.node` stays `>=20.0.0` for source installs.


## [1.5.0] - 2026-10-20

### Added

- **In-app billing**: organizations on an instance connected to a billing service manage their plan without leaving LogTide. Settings > Billing & Usage > Billing (owners and admins only, hidden unless billing is enabled) shows the current plan with its status, renewal date and card, the month's combined telemetry quota, and a monthly/annual plan picker. Owners and admins can subscribe through an embedded Stripe Checkout inside the page, update the payment card the same way, switch plan or billing interval with a price preview before confirming (a payment that needs the bank's confirmation links to the invoice), cancel at period end and resume, and browse the invoice history with hosted and PDF links. When billing is enabled the Usage page's Upgrade and Manage billing buttons lead to this page instead of the external upgrade handoff. A billing outage shows a retryable "temporarily unavailable" state, and a change that the billing service accepted but has not shown yet says so instead of reporting a failure. New frontend dependency: `@stripe/stripe-js`, pinned to exactly 8.11.0; it is loaded lazily, only when a checkout dialog opens on the Billing page, so instances without the billing seam never fetch Stripe.js. Configuration: set `LOGTIDE_BILLING_API_URL` and `LOGTIDE_BILLING_API_TOKEN` together (a partial set aborts startup; the URL must be absolute http or https, the token at least 32 characters). `GET /api/v1/auth/config` then gains `billingEnabled: true`, `@logtide/shared` exports the billing types (`BillingOverview`, `BillingInvoice`, `BillingCheckoutSession`, `BillingCheckoutStatus`, `BillingPreview`, `billingPlanChangeSchema`), and `https://logtide.dev/docs/hosting/` documents the HTTP contract a billing service must implement. Unset: nothing changes and no key is added. The plan picker has a Personal/Business switch and a country selector that show prices with the country's standard VAT included (EU consumers) or excluded, with the same rates as the pricing page on logtide.dev; the choice is remembered in the browser and is display only (checkout still taxes from the billing address).


## [1.4.0] - 2026-10-20

### Added

- **Combined telemetry byte quota**: new `telemetry.max_bytes_monthly` quota (default unlimited) whose usage is the sum of `logs.ingested.bytes`, `spans.ingested.bytes` and `metrics.ingested.bytes` over the UTC calendar month. Over the limit (plus `quota.grace_percent`) log ingestion on every path, `POST /v1/otlp/traces` and `POST /v1/otlp/metrics` answer `429` (with `upgrade_available` when the upgrade handoff is active); grace and blocked notifications format it in bytes. Spans and metric datapoints are now also metered in bytes, as the JSON size of the customer-provided fields of the accepted records (the server-injected `organizationId`, `projectId` and span `time` copy are excluded; spans dropped by PII masking and datapoints the store rejected are not counted), measured before storage on every engine. Quota definitions in the capability registry can now sum several metering signals; the evaluator, the capability usage API and the digest usage warnings read them all. The per-signal quotas are unchanged. Settable through entitlements, the admin API and `CAPABILITY_DEFAULTS_JSON`; shown on the Usage page as "Telemetry (logs, traces and metrics)"; when it has a limit the Usage page hides the quotas left unlimited (every row still shows otherwise), and the "Bytes ingested" summary card is now labeled "Log bytes ingested".
- **Terms and Privacy acceptance**: setting `LOGTIDE_TERMS_URL`, `LOGTIDE_PRIVACY_URL` and `LOGTIDE_TERMS_VERSION` (all three or none, a partial set aborts startup; https URLs, http only for localhost; version non-empty, max 64 characters) makes registration require `acceptTerms: true` (`400 { error: "terms_not_accepted" }` otherwise) and stores the accepted version and time on the user (migration 061 adds `users.terms_accepted_at` and `users.terms_version`, no backfill). Users whose stored version differs from the current one (existing users, SSO users, everyone after a version bump) get `user.termsAcceptanceRequired: true` on `GET /api/v1/auth/me`, a blocking modal in the app with Accept and Log out, and `403 { error: "terms_not_accepted" }` on creating organizations, projects and API keys (and inbound receivers) until they call the new `POST /api/v1/auth/accept-terms` with the current version (`409 terms_version_mismatch` for any other); a page left open shows the modal as soon as a request is refused with `terms_not_accepted`. Ingestion with existing API keys is never blocked. The feature is incompatible with auth-free mode: the backend refuses to start when the terms are configured and the stored auth mode is `none`, and the admin settings API answers `400 terms_incompatible_with_auth_free_mode` to a switch to `none`. `GET /api/v1/auth/config` gains `termsUrl`, `privacyUrl` and `termsVersion`, and the registration form shows a required checkbox linking both pages. Unset: nothing changes, the route is not registered and no key is added.
- **`metrics.max_datapoints_monthly` quota**: new month-to-date quota on ingested metric datapoints (signal `metrics.ingested.datapoints`), default unlimited. Over the limit (plus `quota.grace_percent`) `POST /v1/otlp/metrics` answers `429` with a `partialSuccess.rejectedDataPoints: -1` body, while logs and spans keep flowing. Settable through entitlements, the admin API and `CAPABILITY_DEFAULTS_JSON`; listed on the Usage page as "Metric datapoints (this month)" and counted as a plain number in grace/blocked notifications.
- **Metric datapoint metering**: accepted OTLP metric datapoints are now recorded as the billed `metrics.ingested.datapoints` metering type (previously metrics were not measured at all). Datapoints that were not stored are not counted. It does not use the `ingestion.` prefix, so it shows in usage data and respects `METERING_ENABLED=false`, like spans.
- **Optional email verification**: `REQUIRE_EMAIL_VERIFICATION=true` (default false; any value other than true/false aborts startup, and so does `true` without `SMTP_HOST`) makes newly registered local users confirm their email. Registration still auto-logs in and sends a verification link (`/verify-email?token=...`, 32 random bytes, stored only as a sha256 hash, single use, 24h expiry) through the configured SMTP server in the background, so the response never waits on SMTP (a send failure is logged and the user can resend); until the link is used, `POST /api/v1/projects`, `POST /api/v1/projects/:id/api-keys` and `POST /api/v1/projects/:id/receivers` answer `403 { error: "email_not_verified" }` (checked before the `projects.max` limit). New routes, registered only when the flag is on: `POST /api/v1/auth/verify-email` (`400 invalid_or_expired_token` for unknown, reused, expired or another signed-in user's token, which is not consumed) and `POST /api/v1/auth/resend-verification` (always `202`, the lookup and send run after the response so neither the body nor the timing reveals whether an address exists; 5 per hour per IP plus a 60s per-user cooldown). `GET /api/v1/auth/config` gains `emailVerificationRequired: true` and `GET /api/v1/auth/me` gains `user.emailVerified` only when the flag is on. OIDC users count as verified when the IdP asserts `email_verified: true` for the account's current address, and a new OIDC user without that claim is emailed the verification link on first login; admin-created, LDAP and bootstrap users are verified; changing the email address while the flag is on requires verifying again. The frontend shows a "Verify your email" banner with a resend button and a `/verify-email` confirmation page. Migration 058 adds `users.email_verified_at` (backfilled to `created_at`, default `NOW()`, so existing users and users registered while the flag is off are never locked out) and `email_verification_tokens`.
- **Hourly registration limit**: `REGISTRATION_RATE_LIMIT_PER_HOUR` (positive integer, unset or empty = off, any other value aborts startup) caps `POST /api/v1/auth/register` per client IP over a one-hour window, on top of `AUTH_RATE_LIMIT_REGISTER`. It is keyed by IP only, so a forged `Authorization` header cannot rotate the counter; over the cap the route answers `429` with `Retry-After`.
- **Organizations per user cap**: `MAX_ORGANIZATIONS_PER_USER` (positive integer, unset or empty = unlimited, any other value aborts startup) limits how many organizations one user may own (organization_members role `owner`; memberships as member or admin never count). `POST /api/v1/organizations` answers `403 { error: "organization_limit_reached", message }` at the cap. It is the only path that creates a user-owned organization (registration, invitations and SSO login do not create one); the internal-logging bootstrap and seed scripts are operator actions and are not capped.
- **Organization creations per month cap**: `MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH` (positive integer, unset or empty = unlimited, any other value aborts startup) limits how many organizations one user may create per UTC calendar month, so deleting an organization and creating a fresh one can no longer reset the per-organization monthly quotas. Every `POST /api/v1/organizations` appends a row to the new `organization_creation_log` table (migration 060, no foreign key on the organization so the row outlives a hard delete; always written, even with the variable unset); at the cap the endpoint answers `403 { error: "organization_creation_limit_reached", message }`, checked after `MAX_ORGANIZATIONS_PER_USER`. The counts and the insert now run under a per-user advisory lock, which also stops parallel requests from overshooting `MAX_ORGANIZATIONS_PER_USER`.
- **`projects.max` capability**: new per-org limit on active projects (soft-deleted ones do not count), default unlimited. Enforced on `POST /api/v1/projects` and on `POST /api/v1/projects/:id/restore` (restoring a soft-deleted project re-activates it) under the per-org limit lock, settable through entitlements, the admin API and `CAPABILITY_DEFAULTS_JSON`, and shown as "Projects" on the Usage page.
- **Quota grace and threshold notifications**: new per-org `quota.grace_percent` limit (default null = 0%, also settable through `CAPABILITY_DEFAULTS_JSON` and the admin entitlements API). A quota now blocks at `limit * (1 + grace/100)`; between the limit and that ceiling it reports `grace`. The capability usage API returns a `state` for quota rows and the Usage page shows "In grace" / "Blocked" badges. The first time a quota enters grace or becomes blocked in a UTC month, owners and admins get an in-app notification and an email (deduplicated per org, capability, state and limit value per month from existing notifications, so raising the limit mid-month re-arms the notice at the new ceiling; the check and insert are atomic across backend replicas through a transaction-scoped Postgres advisory lock, so several replicas send one notice and one email; email failures never break the evaluator).
- **Signed upgrade handoff**: setting both `LOGTIDE_UPGRADE_URL` and `LOGTIDE_UPGRADE_SIGNING_SECRET` (min 32 characters; https required except localhost; only one set aborts startup) enables `POST /api/v1/organizations/:id/upgrade-handoff` (owner/admin only, body `{ intent: "upgrade" | "manage" }`). It returns a URL carrying a 10 minute HMAC-SHA256 signed token (`base64url(payload).base64url(hmac)`) that proves user, role and org to an external billing portal without exposing any LogTide session credential. `GET /api/v1/auth/config` gains `upgradeEnabled: true`, capability and quota denials (403/429, including the OTLP logs/traces/metrics `429` bodies) gain `upgrade_available: true`, and the usage page shows Upgrade / Manage billing buttons to owners and admins. All keys and the route are absent when unset.
- **Admin service token**: setting `LOGTIDE_ADMIN_SERVICE_TOKEN` (min 32 characters, shorter aborts startup) lets an external billing service call the org entitlements and retention admin endpoints with a static bearer. The token is compared in constant time and is honored only on those routes (the global auth plugin defers a matching bearer to the route-level check on opted-in routes only); anywhere else it is rejected exactly like an invalid session. Audit entries record `actor: service:admin-service` in metadata. Unset means unchanged behavior.
- **Env-driven capability defaults**: `CAPABILITY_DEFAULTS_JSON` (`{"<capability>": boolean | integer | null}`) overrides the registry defaults at boot, validated against the registry (unknown keys, wrong types or malformed JSON abort startup with a clear error). Entitlement rows still win over defaults. Unset means unchanged behavior.

### Changed

- **Quota evaluator and default quotas**: when any quota default from `CAPABILITY_DEFAULTS_JSON` is finite, `QuotaEvaluator` now evaluates every organization (not only those holding a non-null quota entitlement row), so a default quota actually blocks; with no quota defaults it still queries only orgs with rows.
- **Compose passthrough for hosting variables**: `docker/docker-compose.yml`, `docker-compose.build.yml` and `docker-compose.simple.yml` pass `CAPABILITY_DEFAULTS_JSON`, `LOGTIDE_ADMIN_SERVICE_TOKEN`, `LOGTIDE_UPGRADE_URL`, `LOGTIDE_UPGRADE_SIGNING_SECRET`, `MAX_ORGANIZATIONS_PER_USER`, `MAX_ORGANIZATION_CREATIONS_PER_USER_PER_MONTH`, `REQUIRE_EMAIL_VERIFICATION` and `REGISTRATION_RATE_LIMIT_PER_HOUR` to both the backend and the worker (empty when unset, which is inert).
- **Contributor License Agreement documented**: `CONTRIBUTING.md` (new subsection under Pull Requests), the pull request template checklist and the README License section now point to the CLA Assistant agreement (https://cla-assistant.io/logtide-dev/logtide) and explain that commits must use an email linked to the contributor's GitHub account. Contributions to the core stay AGPLv3; the CLA also lets the maintainer use them in commercial editions.
- **Hosting guide**: new `https://logtide.dev/docs/hosting/` ("Hosting LogTide for others") documents every hosting environment variable with default, validation and semantics, the signed upgrade handoff token format, the service-token routes, the new capabilities and quota/grace behavior, with a type-checked reference verifier in `docs/examples/verify-handoff.ts`, plus guidance for the internal logging organization (subject to finite defaults like any org, give it explicit unlimited rows) and operator notes (`TRUST_PROXY`, the shared service-token rate limit, `METERING_ENABLED=false`, capability renames, evaluation lag). `docker/.env.example` lists all the new variables.
- **Contributing guide**: `CONTRIBUTING.md` now documents the architectural rules every pull request must respect (multi-engine storage, tenant isolation, fail-closed PII masking, correctness under the async buffer, queue/dispatcher/capability abstractions, migrations, deployment footprint), and corrects outdated details: branch from and target `develop`, 80% backend coverage, the dev Compose file path and the `reservoir` package in the project structure.

### Fixed

- **Entitlement limits above 2 GiB**: `organization_entitlements.limit_value` was an `INTEGER`, so any limit of 2^31 or more (every byte quota from 2 GiB up, e.g. a 10 GiB `ingestion.max_bytes_monthly`) failed with "integer out of range" and the admin entitlements API answered `400`. Migration 059 widens the column to `BIGINT`; reads coerce the value back to a number and the API caps `limitValue` at `Number.MAX_SAFE_INTEGER`.
- **Credentials in rate-limit keys**: the global rate limiter keyed requests by the raw `X-API-Key` or bearer token, so with Redis configured every live API key and session token sat in plain text in Redis key names. Keys are now `key:` plus the first 32 hex characters of the credential's SHA-256; counting per credential is unchanged.
- **Docker image builds**: the backend and frontend Dockerfiles installed an unpinned `pnpm`, so they picked up a newer major that no longer reads the `pnpm.overrides` field of `package.json` and rejected the lockfile with `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`, breaking every image build (and the E2E job that builds them). Both Dockerfiles now pin `pnpm@10`, matching the version CI uses.

### Security

- **Bumped `fastify` to 5.12.7** (Dependabot `GHSA-p68q-wchp-6fh7`, `GHSA-667r-xxjv-c9mm`, `GHSA-hwr6-493r-vm6h`, `GHSA-9q9j-q6p8-xq58`, all HIGH, plus `GHSA-w2qp-rph6-63g4`, `GHSA-3m5p-2c4r-xxw2`, `GHSA-4mh8-r7rc-xpvc`): a batch of request validation bypasses (boolean `false` schemas skipped, header schema case normalization, root primitive coercion, async validation result collisions), an authentication bypass through malformed URLs reaching encapsulated not-found handlers, `X-Forwarded-*` spoofing under a hop-count `trustProxy`, and an HTTP/2 trailer crash. Fastify sits on every API request, so the direct dependency floor was raised from `^5.8.5` to `^5.12.7`. As configured, LogTide registers no custom not-found handler, sets `trustProxy` as a boolean (not a hop count), does not enable HTTP/2 and validates most bodies with Zod inside handlers, which limited the practical exposure to the few routes that rely on Fastify JSON schemas.
- **Bumped `nodemailer` to 10.1.7** (Dependabot `GHSA-v53p-9fqp-m79j`, `GHSA-2x7j-588g-ccc2`, both HIGH, plus `GHSA-8vvx-rff5-p5rq`, `GHSA-6vj9-mwq6-2f5v`, `GHSA-8m3c-c648-2xjj`, `GHSA-wmmp-3585-3rmp`, `GHSA-cc9r-2j5m-2m83`): quadratic backtracking and unbounded recursion in the address parser, recipient-domain validation bypasses, a legacy `resolveContent()` signature that skipped the file/URL access switches, and a process-global DNS cache that reused the TLS `servername` across transports. Recipient addresses come from organization members (notification channels, digests, invitations), so the parser issues were reachable by authenticated users; the DNS cache issue was not, since every transport uses the single instance-wide SMTP host. 10.x is a major release whose only breaking change is requiring Node.js 20 (already the project minimum); it ships its own type declarations, so `@types/nodemailer` was dropped and the seven email call sites import `Transporter`/`TransportOptions` as named types.
- **Bumped `js-yaml` to 4.3.2** (Dependabot `GHSA-2883-xcg3-v3hh`, HIGH): the merge-key budget added in 4.3.0 did not count empty merge sources, so the quadratic CPU path fixed in 1.3.0 was still reachable through the Sigma rule, custom dashboard and log pipeline import endpoints. Override floor raised to `>=4.3.2 <5`.
- **Bumped `undici` to 7.30.1** (Dependabot `GHSA-w293-vg96-wgc3` and `GHSA-rfgv-xxqx-mfg5`, HIGH, plus eight MEDIUM/LOW advisories covering WebSocket, cache, retry, dump and decompression interceptors): the only consumer is the SSRF guard's outbound fetch with a plain `Agent` (no `BalancedPool`, interceptors or WebSocket client), so none were reachable as configured. Override floor raised to `>=7.29.1 <8`.
- **Bumped `fast-uri` to 3.1.8** (Dependabot `GHSA-jqff-g426-hqxp`, `GHSA-f65p-4m7j-42xc`, `GHSA-fph4-wmhf-6fwf`, `GHSA-5jgf-p345-68v8`, all HIGH): more host confusion and percent-decoding issues. Still reachable only through `ajv`'s `format: 'uri'` on the Sigma `webhookUrl` field, and outbound requests are decided by the SSRF guard, which re-parses with Node's `URL` and revalidates every hop. Override floor raised to `>=3.1.6 <4`.
- **Bumped `@fastify/busboy` to 3.2.3** (Dependabot `GHSA-xjh9-v7x6-24jw`, HIGH): an oversized multipart boundary causes a denial of service. Multipart parsing is registered only on the source map upload route, behind API key authentication. New root pnpm override.
- **Bumped `devalue` to 5.9.4** (Dependabot `GHSA-mcm9-63f2-9j32`, `GHSA-j22f-vq7h-c4qm`, `GHSA-x5rw-q4pp-hg5g`, all HIGH, plus four MEDIUM/LOW): CPU and memory amplification in `uneval`, shared memory serialization and a `__proto__` key check bypass. Pulled in by SvelteKit and Svelte; the frontend runs with `ssr = false` and no server load functions or form actions, so no attacker-controlled data reaches it on the server. Override floor raised to `>=5.9.3 <6` (6.x is a major that SvelteKit does not yet declare).
- **Bumped `shell-quote` to 1.12.0** (Dependabot `GHSA-pqg4-j6r4-53mv`, CRITICAL): `quote()` emits an unescaped line terminator after a `{ comment }` token, which can inject a command. Used only by development tooling (`concurrently`), never on user input. Override floor raised to `>=1.11.0`.
- **Upgraded `vitest` and `@vitest/coverage-v8` to 4.1.12** (Dependabot `GHSA-82fw-gwwq-j7x9`, MEDIUM): a path traversal / arbitrary file read through `@vitest/mocker` redirect mocks, fixed only on the 4.x line (`>=4.1.11`). Test tooling only. The major upgrade also drops `tinypool`, clearing two critical prototype-pollution-to-RCE advisories (`GHSA-5gmw-xhrv-c9v3`, `GHSA-85c8-ppgw-ccpr`) that `pnpm audit` reported and Dependabot did not. Migration: mocks used as constructors now use `function` implementations (Vitest 4 no longer allows arrow functions with `new`), the backend config drops the removed `poolOptions` (sequential runs are still enforced by `fileParallelism: false`), backend and reservoir set `coverage.include: ['src/**/*.ts']` so files never loaded by a test still count toward the 80% gate, and `@logtide/shared` now declares the `@types/node` it was implicitly getting through Vitest 3.
- **Bumped `brace-expansion` to 5.0.12, `qs` to 6.16.1, `source-map-js` to 1.2.2, `browserslist` to 4.29.3, `baseline-browser-mapping` to 2.11.29 and `postcss-selector-parser` to 6.1.4** (Dependabot `GHSA-6j4f-fj2g-mc7p`, `GHSA-4mjr-xmp4-gh2g`, `GHSA-x5fp-wj9c-mxmx`, `GHSA-68fv-2mgg-jv7q`, `GHSA-73wf-gq98-2v4g`, `GHSA-c83g-rgw3-j3cx`, `GHSA-w5vr-8v7q-w6rv`, `GHSA-w9m9-85wc-3x92`): denial of service issues in build and test tooling (glob expansion, query string parsing in dev servers, source maps, browser target resolution, CSS selector parsing), none on a request path. Raised or added as root pnpm overrides.

## [1.3.2] - 2026-08-22

### Added

- **Panel time ranges**: every window-scoped dashboard panel (`time_series`, `top_n_table`, `geo_map`, `log_table`, `metric_chart`, `metric_stat`, `trace_latency`, `trace_volume`, `detection_events`, `activity_overview`) now accepts one shared preset list: 15m, 1h, 6h, 12h, 24h, 48h, 3d, 7d, 14d and 30d; config forms label the control "Time range" with human-readable labels (#305).
- **Dashboard time override**: a toolbar picker on custom dashboards temporarily overrides the time range of every window-scoped panel (per-panel configs and saved dashboards are untouched); "Panel defaults" restores per-panel windows (#305).

### Fixed

- **Time series panel window**: the `time_series` panel always rendered the last 24 hours regardless of its configured interval; it now honors the window with adaptive bucketing (1m/5m/15m/1h/1d), zero-filled buckets and date-aware axis labels on multi-day ranges (#305).
- **Top services window**: the `top_n_table` service dimension always aggregated the last 7 days regardless of its configured interval; it now honors the window (the continuous-aggregate fast path remains for the 7d default) and supports the Last seen column (#305).
- **Geo map viewport**: the `geo_map` panel no longer destroys and re-fits the map on every auto-refresh; pan/zoom is preserved across refreshes, the map auto-fits only on first paint or when the panel config changes, and a new "Fit data" control re-frames on demand. Mouse wheel over the panel now scrolls the dashboard instead of zooming the map (zoom stays available via the +/- controls, double click and pinch), so scrolling past the panel cannot silently reset the framing, and the map no longer paints above open dialogs (Leaflet pane z-indexes are now contained to the panel) (#304).


## [1.3.1] - 2026-08-18

### Added

- **Live Log Stream rows**: raised the `live_log_stream` panel `maxRows` cap from 50 to 100, matching the Log Table panel (#298).
- **Panel pause**: every dashboard panel gains a Pause/Resume toggle; paused panels are skipped by auto-refresh and batch fetches (manual per-panel refresh still works), and a paused live Log Table freezes its rows while keeping the socket alive (#296).
- **Time series labels**: `time_series` panels accept optional per-level `seriesLabels` (e.g. info -> "Heartbeat"); legend and tooltip use them, falling back to Debug/Info/Warn/Error/Critical (#300).
- **Display preferences**: new Settings > Display card with 12h/24h clock and explicit IANA timezone; all custom-dashboard panel timestamps honor it (browser timezone and 24h remain the defaults) (#297).
- **Top-N metadata dimension**: `top_n_table` panels can rank any flat metadata key (e.g. GeoIP `geo_place`) with limit up to 50, optional level/service filters and a Last seen column; reservoir `topValues` learned `includeLastSeen` on TimescaleDB, ClickHouse and MongoDB (#299).
- **Digest sections**: daily/weekly digest emails can now report on every vertical, with ten new toggleable sections (log level breakdown, top error messages, traces, metrics, alerts, security activity, monitor performance, usage and quota warnings, webhook deliveries, team activity); new sections are off by default and configurable per organization in Settings > Email Digests.

### Fixed

- **MongoDB span sorting**: MongoDB span queries now accept the same sort fields as TimescaleDB and ClickHouse (`duration_ms`, `end_time`, `service_name`, `operation_name`); previously any sort other than `start_time`/`time` was silently ignored.
- **Digest generation follow-ups**: the usage section no longer runs the per-project service/level log scans it discarded, the current/previous reservoir window pairs and the per-project span health lookups now run in parallel, MongoDB gained a `(project_id, duration_ms)` span index for the slowest-spans read, and the digest settings empty state matches the renamed Save Settings button.


## [1.3.0] - 2026-08-11

### Security
- **Bumped `@sveltejs/kit` to 2.70.2** (Dependabot `GHSA-29g2-3rmr-qm68` MODERATE, plus `GHSA-866w-xmhq-wj7x` and `GHSA-wqjv-9729-c5q2`). `GHSA-29g2-3rmr-qm68` is the one that mattered in practice: versions `<=2.70.1` parse the `Accept` header for content negotiation with a quadratic regular expression, so a single crafted header pins a CPU core. The frontend image runs the SvelteKit Node server directly (`CMD ["node", "build/index.js"]` via `adapter-node`), so the header reaches that code path unauthenticated on the public frontend port. The other two advisories cover remote-function form handling (prototype pollution in the file-input deletion path, and a process crash on oversized payloads); LogTide uses no remote functions, so those were unreachable. The root pnpm override floor was raised from `>=2.60.1` to `>=2.70.2`.
- **Bumped `js-yaml` to 4.3.x** (Dependabot `GHSA-52cp-r559-cp3m`, HIGH): versions `>=4.0.0 <4.3.0` expand chained YAML merge keys (`<<`) in quadratic time, so a small document can consume minutes of CPU. `js-yaml` is a direct backend dependency and `yaml.load()` runs on caller-supplied documents in three import endpoints (Sigma rules, custom dashboards, log pipelines), so an authenticated user could stall a worker with a short payload. New root pnpm override pinned to the 4.x line (`>=4.3.0 <5`; 5.x is a major with a changed API).
- **Bumped `undici` to 7.29.0** (Dependabot `GHSA-4cwx-7wf7-3272` HIGH, plus `GHSA-m8rv-5g2x-5cg5`, `GHSA-v3r7-h72x-cjcm`, `GHSA-jr45-8vmc-qm54`, `GHSA-8xcm-r25x-g524`): a set of response-parsing and interceptor issues (cross-user disclosure via degenerate or whitespace-padded cache directives, CRLF injection through a blob body `type`, cookie attribute injection, and response desynchronization in the retry interceptor). LogTide uses `undici` in exactly one place, the SSRF guard's outbound fetch (`src/utils/ssrf-guard.ts`), with a plain `Agent` and no cache or retry interceptor, and sends string bodies without cookie handling, so none of the five were reachable as configured. The override floor was raised from `>=7.28.0 <8` to `>=7.29.0 <8`; the `<8` bound is intentional.
- **Bumped `find-my-way` to 9.7.0** (Dependabot `GHSA-c96f-x56v-gq3h`, HIGH): Fastify's router can be driven into a denial of service over HTTP/2. LogTide serves HTTP/1.1 everywhere (no `http2` option is set on the Fastify instance and no deployment config enables it), so this was not reachable, but the router is on the request path for every API call and the floor is worth holding. New root pnpm override.
- **Bumped `fast-uri` to 3.1.5** (Dependabot `GHSA-7p8r-x3mc-p8w7`, `GHSA-v2hh-gcrm-f6hx`, `GHSA-4c8g-83qw-93j6`, all HIGH): host confusion when parsing authorities that use a backslash introducer or that fail IDN canonicalization, i.e. the parser and a consumer can disagree about which host a URL points at. It reaches LogTide only through `ajv`'s `format: 'uri'`, used on the `webhookUrl` field of two Sigma routes. Nothing security-relevant is decided from that validation: outbound requests are gated by the SSRF guard, which re-parses the URL with Node's `URL`, resolves it with `dns.lookup` and revalidates every redirect hop. The override floor was raised from `>=3.1.2` to `>=3.1.5 <4` (4.x is a major; the `<4` bound keeps Fastify's expectations intact).
- **Bumped `postcss` to 8.5.26** (Dependabot `GHSA-r28c-9q8g-f849`, `GHSA-6g55-p6wh-862q`, both HIGH): an attacker-controlled `sourceMappingURL` comment in CSS makes the previous-source-map auto-loader read an arbitrary `.map` file off disk and fold its contents into the build output. PostCSS runs only at build time here (Tailwind via Vite) over first-party stylesheets, so exploiting it would require already controlling the repository's CSS sources. New root pnpm override.
- **Bumped `brace-expansion` to 5.0.9** (Dependabot `GHSA-rgw5-rvv9-x895` and `GHSA-mh99-v99m-4gvg`, HIGH): the first is an explicit bypass of the `CVE-2026-13149` mitigation this project already pinned for in 1.2.0 (unbounded intermediate arrays), the second an out-of-memory crash from unbounded expansion length. Pulled in transitively through glob/minimatch in tooling, so not on any request path. The override floor was raised from `>=5.0.7` to `>=5.0.9`.
- **Bumped `shell-quote` to 1.10.0** (Dependabot `GHSA-395f-4hp3-45gv`, HIGH): `parse()` is quadratic in the input length (CWE-407). Used only by development tooling and never invoked on user input. The override floor was raised from `>=1.8.4` to `>=1.9.0`.

### Added
- **Log table panel for custom dashboards** (#289): a new `log_table` panel type shows individual log rows (newest first) with user-configured metadata columns resolved with the same semantics as Log Search custom columns (exact key first, then dot path into nested objects, e.g. `http_host` or `geo.city`), so access-log style hit lists (host, client IP, status, GeoIP city) can live directly on a dashboard. Because the panel reads raw rows instead of aggregating, nested paths work on all three storage engines. Built-in time/level/service/message columns are individually toggleable, rows are capped (10-100) and filtered by project, service and levels, cells are single-line with ellipsis and a full-value tooltip by default with an optional wrap mode (the Search table's fixed truncation was the pain point that motivated this), and clicking a row opens the log's context in Search. Two refresh modes: snapshot (dashboard auto-refresh) or live, which tails the project's WebSocket log stream (stream-ticket auth, so the session token never appears in the URL) and filters/resolves columns client-side; live mode requires a specific project and degrades to a visible reconnecting state on connection loss. The metadata path resolver moved to `@logtide/shared` so Search, the panel and the backend fetcher share one implementation. Requested by @SemoTech.
- **Geo map panel for custom dashboards** (discussion #287): a new `geo_map` panel type plots GeoIP-enriched log volume on a world map, with two modes: aggregate bubbles per country (centroid-placed, using a static country centroid table) or per rounded location (~1 km precision) with city-level tooltips. To make this aggregatable on all three storage engines, the `geoip` pipeline step now writes flat metadata keys next to its existing nested object (`<target>_country`, `<target>_country_code`, `<target>_city`, and `<target>_place`, which packs rounded coordinates plus a display label into one value so the map is a single group-by, never a raw-row scan); existing nested output is unchanged and logs ingested before this change simply do not appear on the map. The map renders with Leaflet over a bundled Natural Earth world outline (no tile servers, no CDN assets: works air-gapped and follows the app theme), bubbles scale with the square root of the count, and values that fail defensive parsing (geo metadata is client-written and untrusted) are dropped and surfaced as a skipped-values note on the panel. Filters: time window, log levels, service, hostname; the geo field prefix is configurable for pipelines with multiple GeoIP steps and is validated against a strict charset at the API boundary and again in the fetcher, since it participates in the metadata field name passed to the storage engines.

### Fixed
- **Repeated webhook events no longer get stuck at `pending` forever**: the dispatcher deduplicated double-enqueues through the queue job key, derived from `(organization, event type, event id)`. On the BullMQ backend a job id stays in Redis after the job completes unless `removeOnComplete` is set, so that key deduplicated not just concurrent enqueues but every future occurrence of the same event. Callers that reuse an event id across occurrences (monitor status changes key on monitor, status and URL) therefore delivered only the first ever occurrence: each later one still inserted a delivery row, whose job the queue silently dropped, leaving it visible in the delivery panel at `pending` with `0/5` attempts forever. The graphile backend frees the key when the job ends, so the same code behaved differently per backend. Deduplication is now explicit and bounded in the dispatcher: an identical event still in flight and created within `WEBHOOK_DEDUP_WINDOW_MS` (default 60s) reuses that delivery, and anything older or already terminal starts a new one. Queue job keys are now per delivery row, unique by construction, so the queue can only collapse two workers racing the same row, and all webhook jobs set `removeOnComplete`/`removeOnFail` so a delivery can also be replayed more than once. New index on `webhook_deliveries(organization_id, event_type, event_id, created_at DESC)` (migration 056) for the lookup. Delivery rows already stuck at `pending` stay unprocessable and can be deleted; no new ones will accumulate.
- **Webhook channels pointing at Discord now work**: Discord's webhook endpoint accepts only bodies carrying `content`, `embeds` or file parts, so it rejected the LogTide event envelope with HTTP 400. The "Test channel" button surfaced that as `HTTP 400 Bad Request` and queued events went straight to the dead-letter queue after one non-retryable attempt. Outbound bodies are now formatted per destination in the single dispatch primitive every webhook passes through, so a Discord URL receives one embed per event (title, description, severity color with green for monitor recoveries, per-type fields, organization footer, event link) for every source: channel test, monitors, alerts, incidents, errors, plus retries and replays. Detection covers `discord.com` and `discordapp.com` including `ptb.`/`canary.` subdomains and versioned API paths, and deliberately skips the `/slack` and `/github` compatibility endpoints, which expect their own payload shape. Existing channels need no reconfiguration; the delivery log keeps storing the canonical envelope so replays and the delivery detail view still show the event. The channel form flags a Discord URL as it is typed.
- **Dialogs taller than the viewport no longer hide their own buttons**: `Dialog.Content` is fixed and vertically centred with no height bound, so a dialog whose content exceeded the window spilled off both edges at once, taking the title with it upwards and the action buttons downwards, with no way to scroll to either (the dialog is fixed, so page scrolling does not reach it). Measured on a 1366x768 laptop viewport, the add-panel dialog rendered 938px tall and its "Add panel" button sat 20px below the fold, and the panel config dialog for the new log table panel rendered 1228px tall with "Save" completely out of reach. The dialog primitive now caps at `calc(100dvh - 2rem)` and scrolls as a safety net for every dialog in the app, and the two dashboard dialogs that grow with content (the panel-type list, which gains an entry with every new panel type, and the panel config form) scroll their own body so the footer actions stay pinned and visible. The add-panel dialog was already overflowing by 68px before the log table panel was added; that panel widened the overflow to 170px and pushed the primary action off-screen.
- **Settings -> Organization no longer shows a stale retention value** (#288): the organization object cached in localStorage (kept to avoid a name flash on reload) was never re-fetched once present, so a retention change made in Admin never reached the member-facing Settings page within a persisted session, and hard refreshes did not help. The dashboard now revalidates the organization list in the background on load whenever a cached organization exists (the cache still renders immediately, it just stops being authoritative), and the retention card no longer coerces a missing `retentionDays` to "90 days" via a `|| 90` fallback, which made any stale or pre-retention cached object look like a real 90 day policy; a missing value now renders as a placeholder until the refresh lands. Regression tests added for both the background revalidation and the fallback. Reported by @SemoTech with an accurate frontend root-cause analysis.
- **graphile-worker queue pool no longer crashes the backend on connection loss** (#291): the dedicated `pg.Pool` created for the PostgreSQL queue backend registered no `error` handler, so when the database terminated a pooled connection (routine restart, maintenance, host reboot, `pg_terminate_backend`), the pool's unhandled `'error'` event took down the whole backend/worker process with an uncaught exception (Node's default for unhandled EventEmitter errors). This only affected deployments running the queue on PostgreSQL (no `REDIS_URL`); the main database pool and the LISTEN/NOTIFY client already handled this correctly, the queue pool was the one gap. The pool now logs the error and lets `pg` replace the dead connection, matching the existing pattern in `connection.ts`. Regression test added. Reported by @Erasure5959 with a full production stack trace and root-cause analysis.
- **Syslog collection requirements documented** (discussion #292 follow-up): nothing stated that the bundled Fluent Bit container, which is the only syslog listener (port 514 UDP/TCP, RFC 3164), sits behind the `logging` compose profile and therefore does not run in a default installation; `install.sh` starts the stack without profiles, so users pointing network devices (Cisco, H3C) at port 514 got silence with no hint why. The README's profile list, both example env files, and the `install.sh` closing summary now spell out the two-step enablement (set `FLUENT_BIT_API_KEY`, start with `--profile logging`); `SYSLOG_TZ_OFFSET` is now documented in the env examples too, since RFC 3164 timestamps carry no timezone and devices sending local time otherwise land outside the UI's default 24h window.
- **`FLUENT_BIT_API_KEY` documented in the example env files**: the bundled Fluent Bit services (`--profile logging` and `--profile metrics`) pass `LOGTIDE_API_KEY: ${FLUENT_BIT_API_KEY:-}` to the collector, but the variable appeared in neither `.env.example` nor `docker/.env.example`, so a user following the examples ended up with Fluent Bit sending an empty `X-API-Key` header. Every ingest request was then rejected with 401 while the whole stack looked healthy, which reads as "LogTide is running but receives no logs" (reported in discussion #292). Both example files now document the variable next to `FLUENT_BIT_IMAGE`, including where to create the project-scoped key and what happens when it is empty; the commented entry that `install.sh` writes into the generated `docker/.env` gained the same explanation.

## [1.2.0] - 2026-07-23

### Security
- **Bumped echarts to 6.1.0** (Dependabot `GHSA-fgmj-fm8m-jvvx` / `CVE-2026-45249`). Versions before 6.1.0 render a raw HTML `series.data[i].name` through an `innerHTML` sink into the built-in tooltip of a Lines series when no custom `tooltip.formatter` is set, bypassing the automatic HTML escaping the built-in formatters otherwise apply and allowing script execution. The frontend does not use the Lines series, so LogTide was not exposed in practice, but the dependency is upgraded to clear the advisory and prevent future exposure.
- **Bumped `protobufjs` to 7.6.5** (Dependabot `GHSA-j3f2-48v5-ccww`, MODERATE): versions `>=7.5.0 <=7.6.4` (and the 8.x line up to 8.6.5) can enter an infinite loop while parsing `.proto` option syntax, hanging the thread (DoS). LogTide loads OTLP protobuf via `protobufjs` in the backend ingestion path; it never parses untrusted `.proto` text at runtime, so real exposure was limited, but the root pnpm override floor was raised from `>=7.6.3 <8` to `>=7.6.5 <8` to clear the advisory. Stays on the 7.x line (the `<8` bound is intentional).
- **Bumped `brace-expansion` to 5.0.7** (Dependabot `GHSA-3jxr-9vmj-r5cp` / `CVE-2026-13149`, HIGH): versions `>=3.0.0 <5.0.7` expand consecutive non-expanding `{}` groups in exponential time, so a short all-ASCII input (~90 bytes / 30 groups) can block the calling thread for minutes (DoS). Pulled in transitively (via glob/minimatch in tooling); the root pnpm override floor was raised from `>=5.0.6` to `>=5.0.7`.

### Changed
- **Login failures classified by typed error code, not message strings** (auth provider follow-up): `authenticationService.authenticateWithProvider` now throws a typed `AuthError` carrying the provider's `AuthErrorCode` instead of a plain `Error` built from the user-facing message, and `POST /auth/login` maps that code to the HTTP status and audit reason. Previously the route matched exact message strings, so rewording any of them would have silently turned a wrong-password 401 into a 500 and dropped its `auth.login_failed` audit row. A login while the local provider is disabled or removed now returns a clean `503` (reason `provider_unavailable`) instead of a raw 500. A dedicated `AuthErrorCode.SSO_REQUIRED` distinguishes the SSO-only account case from a wrong password so the audit reason is derived from the code. The HTTP response body is unchanged (still the provider message), so anti-enumeration behavior is untouched. The redundant `usersService.login` (a parallel local-auth path with no production callers that never received the enumeration hardening) was removed and its tests consolidated onto the provider path and the shared `createTestSession` helper.
- **Local login routed through the auth provider registry** (#266, community contribution by @Justy116): `POST /auth/login` now authenticates via the same provider path used by OIDC and LDAP instead of the parallel `usersService.login` implementation, and registration auto-login rides that path too. If the auto-login after signup fails transiently, the endpoint returns 201 with the created user and no `session` (the account stays recoverable via a normal login) instead of propagating a 500 after the user row is already committed. The local provider also gained user-enumeration hardening: the password is verified before the disabled-account check, so a wrong password returns the same generic error whether or not the account is disabled, and only a correct password reveals the disabled state. New `https://logtide.dev/docs/auth-providers/` documents the provider architecture. Follow-up fixes landed with the merge: the register page now handles the sessionless 201 (redirects to login with a "please sign in" toast instead of throwing), the disabled-account and SSO-required login rejections are now recorded as `auth.login_failed` audit events with a `reason` in the metadata (previously only wrong-password failures were audited; the reason never appears in the HTTP response, so anti-enumeration behavior is unchanged), and a failed post-registration auto-login is now logged through internal observability instead of being swallowed silently. Test-suite hardening that the registry routing made necessary: two auth test files deleted every `auth_providers` row including the migration-seeded `local` provider, which (now that login resolves through the registry) broke every login-based test that ran after them, masked intermittently by the registry's 5-minute cache; they now preserve the seeded row and the test setup re-seeds it defensively, since tracked migrations never re-run

### Fixed
- **Persisted time-range / current-project stores keep their value when localStorage is blocked** (pre-release hardening): `timeRangeStore.get()` and `currentProjectStore.get()` re-read localStorage on every call, so in a session where localStorage is unavailable (private mode, disabled, quota) a `set()` still updated subscribers but `get()` kept returning null, breaking the intended cross-page persistence. Both stores now hold an in-memory source of truth (hydrated from localStorage once) that `get()` returns, so a selection survives within the session regardless of localStorage.
- **Digest dispatch passes `last_sent_at` through as a Date** (pre-release hardening): the hourly dispatch cast the already-`Date` column to `string` and re-parsed it (`new Date(x as unknown as string)`), a needless round-trip that risked locale-dependent parsing on the double-fire guard. It now passes the Date straight through.
- **Error-group merge is now scoped to a single project** (pre-release hardening of the merge/duplicate feature added in this release): error groups are unique per `(organization_id, project_id, fingerprint)`, so the same exception type/message/fingerprint legitimately exists in sibling projects of one org. `findDuplicateErrorGroups`, `mergeErrorGroups` and the exception-retag step scoped only by `organization_id`, so the duplicate list could surface another project's group, a merge could delete it, and the retag (an `UPDATE exceptions SET fingerprint=... WHERE organization_id=? AND fingerprint IN (...)`) could rewrite a sibling project's exceptions that shared the same fingerprint string, corrupting them. All three are now scoped to the target group's `project_id` (null-safe). The `merge_key` backfill in migration 055 also now prefers the source-mapped frame (`original_file`/`original_function`), matching `FingerprintService.topAppFrame()`, so backfilled keys line up with the keys the runtime computes for new occurrences. Cross-project isolation regression tests added.
- **A bad client-side telemetry key logged the user out on every page view** (UX audit): the global 401 interceptor treated a 401 from any `/api/v1/` request (other than `/auth/`) as an expired session and bounced the user to `/login`. But ingestion/telemetry endpoints (`/api/v1/ingest`, `/v1/otlp/*`, inbound `/api/v1/receivers/*`) authenticate with an API key or DSN, not the session, so a 401 there means a bad telemetry key, not an expired session. The client-side SDK (`hooks.client.ts`) captures a log on every navigation; if its DSN key is wrong or revoked, each page view returned 401 and the interceptor logged the user out in a loop. Those endpoints are now excluded from the session-expiry logout.
- **Silent PII rule toggles** (UX audit): toggling a PII masking rule on/off or changing its action (mask/redact/hash) updated the rule but showed no confirmation, unlike every other action in that page (create/update/delete all toast). Both now show a success toast, matching the rest of the app's consistent action feedback.
- **Inconsistent time-range selectors across pages** (UX audit): the preset time-range controls on Security, Usage and Metrics were each hand-rolled with different markup (button groups and a dropdown with different styling). They now share one `TimeRangeButtons` segmented component, so they look and behave identically. Logs and Traces keep the richer time-range popover (they support custom ranges); the preset-only pages are now visually consistent.
- **"Total Logs Today" and "Error Rate" collapsed to the last hour** (UX audit): the dashboard stats (project overview cards and custom-dashboard single-stat panels, both via `dashboardService.getStats`) read "today" from the hourly continuous aggregate for everything but the last hour, backfilling only the last hour from raw. When the aggregate is not kept warm (a refresh policy that is not running, seeded/backfilled data, or a fresh install), the older part of today is missing from it, so the total and the error rate silently collapsed to roughly the last hour. Verified live on the hosted demo: 24h = ~1,500 logs, last hour = ~67, yet "Total Logs Today" read ~60 and Error Rate 0.0%. Low-volume organizations now compute today/yesterday from an exact raw count (cheap over the bounded window and independent of aggregate health); high-volume instances keep the fast aggregate path, where live ingestion keeps the aggregate current.
- **The same error split into several error groups** (UX audit): Node.js runtime frames use the `node:` scheme (e.g. `node:internal/process/task_queues`), which was not in the exception detector's library-pattern list, so `isAppCode` classified them as application code. Async stack traces vary in which internal frames they carry, so those frames leaked into the stack fingerprint and the same logical error (observed live: one `TypeError: Cannot read properties of undefined (reading 'selectFrom')` at `products/routes.js:130` fanned out into 5+ groups of 60/48/46/1/1 occurrences). `node:` frames are now treated as library code: excluded from the fingerprint (so recurrences of one error collapse into a single group) and no longer shown under "Show App Code Only". Fingerprints for errors whose stacks included `node:` frames change, so existing groups re-consolidate going forward rather than retroactively. Regression tests added.
- **Sidebar flashed "Select organization" on a hard reload** (UX audit): the organization store only persisted the selected org's id and started with `currentOrganization: null`, so a full page load of any dashboard sub-route rendered "Select organization" in the sidebar until the org list finished fetching. The store now caches the whole selected organization object and hydrates its initial state from it, so the org name renders immediately and is reconciled with the authoritative list once it loads (falling back cleanly if the cached org no longer exists). `clear()` was also fixed to reset to an empty state instead of the module-load initial state, so logout no longer restores the cached org.
- **Project overview stat cards showed wrong trend units and a mislabeled window** (UX audit): the shared `StatsCard` hardcoded every trend as "N% from last period", so the "Active Services" card, whose trend is an absolute count delta (services today minus yesterday), rendered a plain count with a bogus "%" ("+1.00% from last period" for one new service). The card now takes an optional trend `unit` and `label`: Active Services shows "+1 vs yesterday", Error Rate shows its change in percentage points ("pp"), and Total Logs/Throughput keep percentages with accurate "from yesterday"/"from last hour" labels. Separately, the Error Rate card described itself as "last 24h" while the value it shows is today's rate (since local midnight); the description now reads "Error rate today" to match the number.
- **Error groups always showed "unknown" affected service on ClickHouse and MongoDB** (UX audit): the `error_groups` service attribution was computed by a Postgres trigger that resolved the service with `SELECT service FROM logs WHERE id = NEW.log_id`. On non-TimescaleDB reservoir backends the ingested logs never land in the Postgres `logs` table (there is deliberately no foreign key on `exceptions.log_id`, "no FK due to hypertable"), so the lookup returned NULL and every error group was attributed to `unknown`, regardless of the real emitting service. The ingestion path already knows the service (`log.service`), so it is now carried on the `exceptions` row (new nullable `service` column, migration 054) and the trigger prefers it (`NEW.service`), falling back to the logs lookup on TimescaleDB and only then to `unknown`. New occurrences also merge the real service into existing groups via the ON CONFLICT path, so groups previously stuck on `unknown` recover as they recur. Multi-engine regression tests added.
- **Monitoring page used unstyled native `<select>` dropdowns** (UX audit): the project picker, New Monitor project/type selectors, incident severity/status selectors, and the status-page visibility selector all rendered the browser's native `<select>`, which looked out of place next to the custom dropdowns used everywhere else in the app. All six now use the shared `Select` component, so styling, focus, and open/close behavior match the rest of LogTide.
- **Metrics Explorer showed duplicate project and time-range selectors** (UX audit): the Explorer tab's "Filters" card repeated the project and time-range selectors that already live in the always-visible page header (both bound to the same state), so the tab presented two of each control at once. The Filters card now keeps only the Explorer-specific metric selector; project and time range are driven solely by the header controls.
- **Projects page browser tab title said "Dashboard"** (UX audit): the `/dashboard/projects` list page hardcoded `<title>Dashboard - LogTide</title>`, so the browser tab and history entry read "Dashboard" instead of "Projects". Now titled "Projects - LogTide", matching every sibling page.
- **Members "Joined" column mixed absolute and relative dates** (UX audit): the settings members table used a local formatter that showed "Today"/"Yesterday"/"N days ago" for recent joins but flipped to an absolute `M/D/YYYY` date after a week, so the column mixed two formats side by side. It now shows a single consistent short date ("Apr 12, 2026") with the relative time in a hover tooltip, via a shared `formatDateShort` helper. The bespoke local formatter was removed.
- **Ingestion health counters no longer depend on the metering toggle** (#279). `METERING_ENABLED=false` silently suppressed every `ingestion.*` counter, including `ingestion.pii_rejected`, the safety counter for records dropped because PII masking failed. That toggle governs usage and resource metering, while the `ingestion.*` counters are operational health signals already excluded from tenant usage breakdowns by a prefix filter, so they now bypass it. The buffer hard cap still applies to them: that is a memory valve, not a feature switch.

### Added
- **Custom time range now uses a calendar with explicit time inputs** (UX audit): the log/trace time-range picker's "Custom" option replaced the two native `datetime-local` inputs (an inconsistent, browser-styled widget) with a proper in-app range calendar (new shadcn-style `RangeCalendar` wrapping bits-ui, so it matches the rest of the UI) plus dedicated "From time" / "To time" inputs for choosing the hour. The stored value stays `YYYY-MM-DDTHH:mm`, so URL sync, the shared time-range store, and deep links are unchanged. Adds the `@internationalized/date` dependency (already used by bits-ui).
- **Auto-merge duplicate error groups at ingestion**: builds on the manual merge below so new occurrences stop creating duplicates in the first place. Alongside the exact stack fingerprint, each group now has a coarser `merge_key` (exception type + normalized message + the top application frame). When an incoming exception has no exact fingerprint match but shares a `merge_key` with an existing group in the same project, it folds into that group instead of spawning a duplicate; errors thrown from different sites, or with different messages once dynamic tokens (numbers, UUIDs, hex, emails, quoted strings) are masked, stay separate. The key is computed by a single Postgres function `logtide_merge_key` used by the trigger, the runtime fold lookup, and a one-time backfill of existing groups (migration 055), so there is no SQL/JS normalization to keep in sync; library-only exceptions (no app frame) get a null key and are never auto-merged. The manual "Merge N" banner remains for historical splits. DB-backed tests cover fold, throw-site separation, dynamic-message folding, and the library-only null case.
- **The time window is remembered across logs and traces** (UX audit): picking a range (or a custom window) on Logs now carries over to Traces and vice versa, via a shared `timeRange` store persisted in localStorage. Each page validates the stored preset against what it supports and falls back to its default otherwise; deep links with explicit from/to still win. Metrics/Security/Usage keep their own preset vocabularies.
- **The selected project is remembered across pages** (UX audit): Metrics, Traces and Monitoring each defaulted to "the first project" independently, so moving between them kept resetting which project you were looking at. A shared `currentProject` store now persists the last project you selected (localStorage) and those pages default to it when it is still valid, falling back to the first project otherwise. Deep links with an explicit project still win.
- **Recent searches in log search** (UX audit): the log search page remembers your recent query terms (in localStorage) and shows them as one-click chips under the search bar when the box is empty, with a Clear action. Capped at the last 8, deduplicated.
- **Dashboard auto-refresh** (UX audit): the custom dashboard header has an auto-refresh control (off / 30s / 1m / 5m) that periodically refreshes all panels of the active dashboard. The choice persists in localStorage and pauses automatically while editing the layout so a refresh cannot clobber unsaved edits.
- **Row density toggle in log search** (UX audit): a Cozy/Compact toggle in the table toolbar (styled as an outline button to match the neighbouring Columns control) tightens row padding for scanning more logs at once, persisted in localStorage. (Custom columns were already persisted per project.)
- **Error regression detection** (UX audit): when an error group that was marked resolved starts occurring again, it is now automatically reopened (status back to open, resolution cleared) and its notification is flagged as a regression, with distinct wording across the in-app notification ("Regression: ..."), the email subject ("[Regression] ..."), and the webhook envelope (high severity plus an `is_regression` field). Previously a resolved error could recur silently and stay hidden in the resolved bucket. Job + wording covered by tests.
- **Merge duplicate error groups** (UX audit): complements the fingerprint fix above for groups that already split before it landed. The error detail page detects other groups with the same exception type and message and offers a one-click "Merge N" that folds them into the current group: their exceptions are reassigned to the target fingerprint (so trend and logs stay complete), occurrence counts and affected services are summed/unioned, and first/last-seen are widened, all in one org-scoped transaction. New `GET /api/v1/error-groups/:id/duplicates` and `POST /api/v1/error-groups/:id/merge` (membership-checked, cross-org merges refused). Service + org-isolation tests added.
- **Shareable log search URLs** (UX audit): the log search page now writes its active filters back to the URL (query text, project, service, levels, trace/session id, and a custom time range), so a search can be bookmarked or sent to a teammate and reopened exactly as filtered. It reuses the existing (idempotent) deep-link reader, uses `replaceState` so it does not spam history, and skips the write when nothing changed. (The errors page already synced its filters; traces already accepts deep links.)
- **Command palette searches your data, not just navigation** (UX audit): typing in the palette now offers "Search logs for ...", "Search errors for ...", and, when the text looks like a 16/32-char hex trace id, "Open trace ...". The log search page learned a `q` query param and the traces page learned a `traceId` param so these deep links land pre-filled.
- **Duplicate monitors and alert rules** (UX audit): the monitoring list has a Duplicate action that opens the New Monitor form pre-filled from an existing monitor (name suffixed "(copy)"), and the alerts list has a Duplicate action that opens the builder pre-filled with the full rule (service, levels, threshold, time window, rate-of-change settings, metadata filters and notification channels). The alert builder's prefill was generalized into a single `AlertBuilderPrefill` object shared by duplicate and create-from-error.
- **"Create alert" from an error group** (UX audit): the error detail page has a Create alert button that opens the alert builder prefilled from the error, the name seeded from the exception type, levels set to error/critical, and the service filled in when the group is attributed to a real service. The builder accepts optional prefill props and the alerts page reads them from query params (then strips them so a refresh does not reopen the dialog).
- **Metrics empty state now shows copy-ready OTLP setup** (UX audit): the "No metrics found" state was a bare icon and one line. It now mirrors the traces empty state with a proper onboarding panel: Node.js/Python/Go OpenTelemetry metric-exporter snippets (pointing at `/v1/otlp/metrics`) with copy buttons, quick links to get an API key and the OTLP/OpenTelemetry docs, and a preview of what metrics unlock.
- **Theme "System" option** (UX audit): the theme control is now a Light / Dark / System menu instead of a two-state toggle. "System" follows the OS color scheme and tracks it live (a `prefers-color-scheme` change flips the app without a reload). The stored preference persists across sessions; existing consumers still read the resolved light/dark theme, and the previous `toggle()`/`set()` helpers keep working.
- **Search term highlighting and relative-time tooltips in log search** (UX audit): in full-text mode the matched query terms are now highlighted in the message column (rendered as plain text segments, never `{@html}`, so no markup injection), and each log's absolute timestamp carries a relative-time tooltip ("3 minutes ago") on hover.
- **Clock skew detection for spans and metrics** (follows #279). Extends the log-side detection to OTLP span and metric ingestion: a span whose `end_time`, or a metric data point whose `time`, sits more than 24 hours in the past or more than 5 minutes ahead of the server clock is counted and surfaced on the project overview, never rejected. Spans are observed on `end_time` rather than `start_time` on purpose: a span that STARTED 27 hours ago is routinely legitimate, since spans are exported at end and batch jobs, long transactions and long-poll connections all produce old start times. Clock skew shifts both ends together while a long span moves only its start, so `end_time` is what separates a broken clock from a slow operation. Unlike the log threshold, which is exactly the maximum alert `time_window` and therefore an exact statement, the span and metric thresholds are a judgement call: no alert rules run over them, and the harm is that the data is invisible in the time windows of trace views and dashboards. Counters are `ingestion.span_timestamp_skew` and `ingestion.metric_timestamp_skew`, kept under the `ingestion.` prefix because both the tenant usage-breakdown exclusion and the metering-toggle bypass key off it literally. The project ingestion health endpoint now reports skew per signal, and the banner carries per-signal copy: the log wording ("cannot trigger an alert", "omit the time field") is false for spans and metrics.
- **Ingestion clock skew detection** (#279). Logs whose client-supplied `time` is more than 24 hours in the past or more than 5 minutes ahead of the server clock are counted and surfaced, on the project overview page for tenants and in admin ingestion health for operators. Such logs are stored and searchable but can never be counted by a threshold alert rule, whose largest window is 24 hours, which previously made a misconfigured shipper look like an alerting bug: ingestion worked, rules were enabled, channels tested fine, and no alert ever fired. The 24 hour threshold is derived rather than chosen, being the maximum configurable alert `time_window`. The logs are never rejected, so backfilling historical data stays valid, and detection is always on with no configuration to get wrong. Detection runs inside the existing record-building pass in `ingestLogs`, the single choke point for every log path (batch, Fluent Bit, OTLP, receivers), at a cost of one subtraction per record.
- **Scheduled email digest reports, completed and enabled** (#154): the digest feature whose foundation landed in #209 (and shipped disabled since 1.0.0-beta) is now finished and active. The report grew from log volume only to five sections, each with a quiet empty state: log volume with period-over-period trend, top 5 services by error+critical count with delta vs the previous period (engine-agnostic via `reservoir.topValues`, so TimescaleDB/ClickHouse/MongoDB all work), new error groups first seen in the period (`error_groups.first_seen`), a security summary (windowed detection totals and top triggered Sigma rules read from raw `detection_events` to avoid continuous-aggregate staleness, plus a point-in-time open/investigating incident count), and monitor uptime (aggregated from `monitor_uptime_daily`, section omitted for orgs without monitors). Emails are now real HTML built on the shared `email-templates.ts` component library (inline CSS, escaped user-controlled strings, en-US number formatting) with the full report duplicated in the plaintext fallback, and the base template footer learned an `unsubscribeUrl` variant so digest recipients (who may have no account) get a one-click unsubscribe instead of the channel-settings link. Scheduling was redesigned: instead of one cron per organization registered at worker boot (which could never pick up config changes at runtime, because graphile-worker cron items are fixed once the runner starts), a single static hourly `digest-dispatch` cron sweeps enabled `digest_configs`, matches `delivery_hour`/`delivery_day_of_week` against the current UTC hour, and enqueues `digest-generation` jobs with hour-keyed dedup keys and a `last_sent_at` double-fire guard (migration 053), so config CRUD is live on both queue backends with no restart. New management surface: session-auth CRUD under `/api/v1/digests` (config upsert/delete, recipient add/remove/resubscribe with token rotation on resubscribe, membership for reads and owner/admin for writes, audit-logged as `digest.*`, recipients capped by a new `digests.max_recipients` capability with the canonical 4-case tests), a public `POST /api/v1/digests/unsubscribe` where the 32-byte random token is the credential (idempotent, returns a masked email), an "Email Digests" settings page (schedule card with UTC delivery time and recipient management) and a public `/unsubscribe` page consumed by the email footer link. The worker-side disable comment from the beta is gone: the dispatch cron registers at boot

## [1.1.0] - 2026-07-08

### Added
- **Inbound webhook receivers** (#155): external systems (CI/CD, uptime monitors, arbitrary tools) can now push events into LogTide through per-receiver tokenized endpoints (`POST /api/v1/receivers/:id/:token`, `lr_`-prefixed tokens stored as SHA-256 hashes, timing-safe compare; the URL is the credential since GitHub/Uptime Robot cannot send custom headers). Three adapters normalize payloads into log entries: GitHub (workflow_run and deployment_status events with conclusion-to-level mapping; ping and unsupported events marked skipped), Uptime (shape-detects Uptime Robot alertType and Better Stack incident payloads), and Generic JSON (optional dot-path field mapping with levelMap and defaults, validated by a shared Zod schema; full payload always preserved in metadata). The endpoint answers 202 and processing is asynchronous via a new `receiver-events` queue job (queue abstraction, both backends), which runs the adapter, validates against `logSchema` and ingests through `ingestionService.ingestLogs`, so PII masking (fail-closed), usage quotas, Sigma detection, pipelines, metering and live tail all apply automatically; the outcome (processed/skipped/failed, normalized output, error) is recorded on a `receiver_events` row pruned to the last 100 per receiver. Management: project-scoped CRUD + recent-events API under `/api/v1/projects/:projectId/receivers` (session auth, audit-logged as `receiver.created`/`receiver.deleted`), a new `receivers.max` capability limit enforced with the canonical withLimitLock pattern (4-case + race tests), and a "Webhook Receivers" section in project settings (create dialog with adapter picker and generic field-mapping inputs, one-time URL reveal with copy, enable/disable switch, recent-events viewer with raw/normalized JSON). Migration 052 (`receivers`, `receiver_events`); public docs in `https://logtide.dev/docs/receivers/`
- **Soft-delete for projects with a 30-day grace window**: deleting a project now moves it to a recoverable "trash" state (`deleted_at`) instead of removing it immediately. Its logs, traces and metrics stay queryable and the project stays viewable read-only during the window (the project detail layout loads with `includeDeleted`, shows a "deleted (read-only)" banner with the permanent-deletion date, and hides the Settings tab); a "Restore" action brings it back. A daily purge worker (3 AM) hard-deletes projects past the grace window, calling `reservoir.purgeProject()` to clear logs/spans/metrics from every storage engine before deleting the row. Name and slug uniqueness moved to partial unique indexes (active projects only) so a deleted project's name/slug can be reused; restoring into a name or slug a new active project has since taken is rejected with a 409 instead of a raw constraint error. Soft-deleted projects are excluded from listings, data-availability widgets and API-key verification (ingestion is refused immediately, with the key-verification cache invalidated on delete). New `POST /api/v1/projects/:id/restore` and `GET /api/v1/projects?includeDeleted=true`. Migrations 050 (soft-delete column + partial indexes) and 051 (drop `ON DELETE CASCADE` from logs/spans/metrics so an out-of-band project delete cannot bulk-wipe data; the purge worker clears reservoir data explicitly first)

### Fixed
- **Log total no longer disagrees with the visible logs on TimescaleDB** (#271): the displayed result count came from the Postgres query planner's row estimate, which is unreliable at small scale (stale `ANALYZE` stats, few rows per chunk) and could be wrong in both directions, so the header showed a total that did not match the listed logs. `countEstimate` now falls back to an exact `COUNT` below a 50k-row estimate and keeps the fast planner estimate above it, so small and moderate deployments see an accurate total while large datasets stay performant.
- **Dashboard editing over plain HTTP on a LAN IP** (#272): adding a panel called `crypto.randomUUID()`, which only exists in a secure context (HTTPS or localhost), so it threw when LogTide was accessed over plain HTTP by IP. Panel IDs are now generated through a `uuid()` helper that falls back to `crypto.getRandomValues()` (available in non-secure contexts) when `randomUUID` is missing.
- **Hosts missing from the filter dropdown** (#273): `getDistinctHostnames` clamped its lookup window to 6 hours regardless of the selected range, so hosts that had only logged 6-24h ago were dropped from the hosts dropdown even though their logs were still visible in the (24h) logs view. The window now honors the requested range (default 24h, matching the log query default) so the dropdown lists every host with logs in the same window; hostnames stay cached for 5 minutes to bound the JSONB distinct cost.
- **Activity Overview chart stuck 1-2h behind live data** (#274): on TimescaleDB the panel read its logs/spans/detections series entirely from continuous aggregates, whose refresh policy (`end_offset = 1 bucket`, running once per bucket) never materializes the most recent 1-2 buckets, so the chart's latest edge showed empty while logs were still arriving (the raw-backed logs view stayed current, which read like a timezone offset). The panel now reads the cagg only up to a bucket-aligned cutoff two buckets back and backfills the recent tail live from the raw tables, keeping the fast aggregate for the bulk of the window while the latest buckets track real time. ClickHouse/MongoDB are unaffected (no continuous aggregates); alerts already read raw.
- **Top Services table window was unlabeled** (#275): the "Top Services by Volume" widget covers a fixed 7-day window (and its total is a 7-day total), but it sat next to the 24h-framed activity chart with no window label, so its service list and total looked inconsistent with the logs page (which follows the selected range, 24h by default) and read like stale/stuck data. The widget title now states its window ("Last 7 Days") so the different counts are self-explanatory; the 7-day window itself is intentional (daily continuous aggregate for the historical span) and unchanged.

### Fixed
- **Docker container logs showed the container ID instead of the name** (#269): the shipped Fluent Bit pipeline had a `Copy container_name service` filter, but nothing ever set `container_name` (the Lua script only extracted the container ID from the log filepath, where the name does not appear), so the copy was a silent no-op and logs reached LogTide with no `service` and only `container_id`/`container_short_id` in metadata. `extract_container_id.lua` now resolves the container name from the container's `config.v2.json` (already available through the existing read-only `/var/lib/docker/containers` mount), caches it per container, and falls back to the 12-char short ID when the file is missing or unreadable, so the `service` field always gets the container name (or at worst the short ID). Verified end-to-end against the real `fluent/fluent-bit` image

## [1.0.3] - 2026-06-26

A security-focused release. It resolves a batch of privately reported issues (coordinated disclosure via KIberblick.de): cross-tenant read on the dashboard API endpoints, stored XSS via OTLP `service.name` in the service map, an open redirect on the auth-free login/register path, a DNS-rebinding gap in the SSRF guard's HTTP path, a first-admin bootstrap promotion race, and a capability-limit check-then-act race; trace span attributes are now PII-masked as well, and `service.name` is sanitized at ingestion as defense in depth. No database migrations; drop-in upgrade. Alongside the security work: two correctness follow-ups from the multi-engine bug-hunt sweep (issue #255): Sigma detection now honors full SigmaHQ field-modifier chains, and the service-map p95 is a true window percentile on every storage engine. The storage-layer change was validated against real ClickHouse, MongoDB and TimescaleDB. This line also fixes two operational bugs: a Redis memory leak where completed/failed BullMQ jobs were never evicted, and a nightly SigmaHQ sync that re-imported the whole catalog as enabled and auto-created alert rules. Plus a few frontend touch-ups: theme-aware trace/session IDs in the log detail, per-occurrence trace links on the error page, metadata copy buttons, a breadcrumbs timeline and nested metadata columns in log search.

### Security
- **Cross-tenant read on the dashboard API endpoints (fixed)**: the five dashboard endpoints (`/api/v1/dashboard/stats`, `/timeseries`, `/top-services`, `/timeline-events`, `/recent-errors`) plus the newer `/activity-overview` took `organizationId` from the query string and only ran the organization-membership check behind `if (request.user?.id)`, which is set for session auth only. For API-key auth `requireFullAccess` lets any non-write key through without setting `request.user`, so the membership check was skipped and the org was read from the attacker-supplied query rather than the key's bound `request.organizationId`; when `projectId` was omitted the project-in-org check was skipped too. A holder of any full-access API key (bound to org A) could read another organization's dashboard data by passing that org's id. All six handlers now route through a shared `resolveDashboardScope` that, for API-key auth, requires the requested org to match the key's bound org and the requested project to match (defaulting to the key's bound project when omitted), mirroring `resolveQueryProjectId` which already protects the query and traces routes. Session auth keeps the org-membership and project-in-org checks. Reported privately via KIberblick.de
- **Stored XSS via OTLP `service.name` in the service map (fixed)**: `service.name` from ingested traces passed through `sanitizeForPostgres`, which only strips null bytes, so `< > " '` survived into `span.service_name` and were served verbatim by the service-map API. In `ServiceMap.svelte` the ECharts `tooltip.formatter` returned a raw HTML string built from `params.name` / `params.data.source` / `params.data.target`, and ECharts renders tooltip output as HTML, so a `service.name` like `<img src=x onerror=...>` executed in the browser of any operator who opened the project's service map and hovered the node or edge. User-derived tooltip values are now HTML-escaped via a shared `escapeHtml` util (also adopted by the SIEM HTML report builder, replacing its private copy). Stored data is left raw on purpose (escaping at the sink, not the store, avoids double-encoding and keeps the JSON API correct). Reported privately via KIberblick.de
- **Open redirect on auth-free login/register (fixed)**: in `authMode === 'none'` deployments the login and register pages forwarded the user-supplied `redirect` query parameter via `goto(redirectUrl)` with no validation, while the normal submit path already checked it. The check now lives in a shared `isSafeInternalPath`/`safeRedirect` helper used by both the auth-free and normal paths on both pages; it requires a single-leading-slash path and rejects protocol-relative forms including the backslash variant (`/\evil.com`) that some browsers normalize to `//`. Reported privately via KIberblick.de
- **SSRF guard now pins the validated IP (DNS rebinding hardening)**: `safeFetch` resolved and validated the target host, then let `fetch()` re-resolve at connect time, leaving a resolve-then-connect window where a hostname could rebind to an internal address between check and connect (the TCP monitor path already pinned, the HTTP path did not). The HTTP(S) path now connects through a per-request undici dispatcher whose lookup is pinned to the already-validated address, so the socket reaches the exact IP that passed validation; TLS SNI and certificate validation still use the original hostname. Reported privately via KIberblick.de
- **First-admin bootstrap race (fixed)**: `createUser` decided the automatic first-admin promotion with a non-atomic `hasAnyAdmin()` check followed by a separate insert, so concurrent registrations in the zero-admin window could each observe "no admin yet" and all be promoted. The check-then-insert now runs inside a transaction holding a Postgres advisory lock, so at most one registration wins the promotion. Only reachable before the first admin exists (and closed entirely when `INITIAL_ADMIN_*` is set). Reported privately via KIberblick.de
- **Capability limit check-then-act race (fixed)**: resource-creating routes (api keys, custom dashboards, alert rules, sigma rule import/enable, notification channels) ran `COUNT -> assertWithinLimit -> insert` without serialization, so parallel requests could each read a count under the limit and then all insert, exceeding a configured finite cap (a quota bypass, not a tenant boundary; the OSS default has no finite limits). The count+create now runs through a shared `withLimitLock` helper that takes a per-organization, per-capability transaction-scoped advisory lock, so concurrent creators of the same resource type serialize and the cap holds. Reported privately via KIberblick.de
- **Defense-in-depth on OTLP `service.name` at ingestion**: complementing the service-map output-encoding fix above, ingested `service.name` (for logs, spans and metrics) is now run through a shared `sanitizeServiceName` that strips control characters (C0/DEL/C1, including null bytes) and caps the length, while deliberately preserving otherwise legitimate characters (escaping still happens at each sink). This keeps a raw payload from resurfacing through a sink that is added later or forgets to encode. Suggested by KIberblick.de
- **PII masking now also covers trace span attributes**: masking was wired only into log ingestion, so trace spans were stored with their attributes verbatim. Spans routinely carry `http.request_body` / `http.response_body` (plaintext credentials, JWTs), `net.peer.ip` and user agents, all persisted unmasked. `tracesService.ingestSpans` now runs the same org/project masking rules over each span's `attributes`, `resourceAttributes` and event/link attributes before storage, and drops (fail-closed) any span whose masking throws. Because request/response bodies are opaque stringified JSON that field-name rules can't see into, those body attributes are deep-masked (parse the JSON, mask `password`/`token`/email inside, re-serialize) with full redaction as a fallback when the value is not parseable JSON. Metric attributes are not yet masked (tracked separately)

### Added
- **Per-occurrence trace links on the error detail page**: each log in an error group's Logs tab now shows a "View Trace" action when that log carries a trace context, opening the existing trace timeline. The error-group logs endpoint (`GET /api/v1/error-groups/:id/logs`) now surfaces the `traceId` it already loaded from storage and previously discarded; no schema change, no migration
- **Copy buttons on metadata blocks**: the log search expanded detail and the Log Context dialog now have a one-click copy on each metadata block (with copied feedback), so a log's metadata JSON can be grabbed without selecting it by hand
- **Breadcrumbs timeline in the log search detail**: when a log carries `metadata.breadcrumbs`, the expanded row now renders a collapsible "Breadcrumbs (N)" timeline (the same `BreadcrumbTimeline` view already used in the Log Context dialog) instead of leaving them buried in the raw metadata JSON
- **Nested metadata columns**: custom metadata columns in log search now accept dot-notation paths (e.g. `sdk.name`) to read into nested objects. Exact top-level keys still win first, so flat keys that contain dots (e.g. `debug.trace_id`) keep resolving; object/array values render as compact JSON, and the full value is available on hover

### Fixed
- **Admin usage page returned 403 for organizations the admin wasn't a member of**: the metering endpoints (`/usage`, `/usage/breakdown`, `/usage/storage`, `/usage/capabilities`) gated solely on org membership, so the platform Admin > Usage page (which lists every organization) got "Forbidden" whenever a selected org wasn't one the admin personally belonged to. Platform admins (`is_admin`) now bypass the membership check on these read endpoints; the queries stay filtered by the requested `organizationId`, so tenant scoping is unchanged
- **Trace volume / trace latency dashboard panels were empty on ClickHouse and MongoDB**: both panel fetchers read span data straight from the Postgres `spans` hypertable and its continuous aggregates and short-circuited to an empty series when `reservoir.getEngineType() !== 'timescale'`, so on ClickHouse/MongoDB deployments (where spans live in those engines) the panels returned no data. Added a multi-engine `reservoir.getSpanTimeseries` (time-bucketed span volume + true window p50/p95/p99 from raw spans: `percentile_cont` on TimescaleDB, `quantile` on ClickHouse, `$percentile` on MongoDB) and switched both fetchers to it. The ClickHouse and MongoDB paths mirror the validated `getServiceHealthStats` percentile approach
- **UI dates and numbers no longer follow the machine locale**: across the frontend many `toLocaleDateString`/`toLocaleTimeString`/`toLocaleString` calls were made with no locale (or `undefined`), so on a non-English host they rendered localized weekdays/months (e.g. "mercoledi") and localized number grouping. All user-facing date/time/number formatting is now pinned to `en-US` (the project convention), so the UI reads the same regardless of the server/browser locale. Swept 51 files
- **Error detail trend bars were invisible**: the occurrence-trend chart on the error detail page rendered only the weekday labels and no bars. The bars used a percentage `height` whose parent column had no definite height (`items-end` left the columns sized to content), so the percentage collapsed to zero. The columns now take full height with the bar anchored in a flex track, so the bars render (a small baseline is kept for non-zero days)
- **Redis memory leak: completed/failed jobs were never evicted**: the BullMQ queue adapter defined sane `removeOnComplete`/`removeOnFail` cleanup defaults on the queue, but its `add()` then passed `removeOnComplete: undefined` / `removeOnFail: undefined` on every job. BullMQ merges per-job options over the queue defaults with `Object.assign`, which copies the `undefined` keys and so wiped the cleanup config, making BullMQ retain every completed and failed job hash (and its full payload) in Redis forever. With the high-volume ingestion jobs (`sigma-detection`, `log-pipeline`, `exception-parsing`) carrying whole log batches, Redis grew unbounded (multi-GB) while the dashboard still showed 0 waiting / 0 failed. `add()` now omits those keys unless the caller sets them, so the queue-level retention (keep 100 completed/1h, 50 failed/24h) applies
- **Nightly SigmaHQ sync re-imported the entire catalog and auto-created alert rules**: the 2:30 AM cron called the sync with no rule selection, falling into the "fetch ALL rules" path that pulled the whole SigmaHQ catalog (~2000+ rules) and inserted them all as `enabled = true` (the `sigma_rules.enabled` column defaults to true and the insert never set it), so an org that had enabled 5-6 rules woke up with thousands active. The same cron passed `autoCreateAlerts: true`, which inserted an `alert_rules` row per synced Sigma rule, so Sigma rules appeared to "turn into" alert rules overnight. The cron now syncs only the rules the org already imported (by `sigmahq_path`) to refresh their detection content, and never auto-creates alert rules; Sigma rules stay independent. (Does not retroactively clean rules/alerts already created; a one-off cleanup is tracked separately)
- **Log Context dialog no longer overflows on wide content**: a wide metadata `<pre>` or breadcrumb entry stretched the whole dialog (the grid children had `min-width: auto`); the content now stays within the dialog and the wide block scrolls on its own axis
- **Sigma compound field-modifier chains were silently truncated**: the matcher split a field key like `CommandLine|utf16le|base64offset|contains` on `|` but kept only the first modifier, so any rule using a transform-plus-comparator chain (or a PowerShell `-enc` style `utf16le|base64offset|contains`) matched incorrectly. The whole chain is now parsed and applied in order: transforms (`base64`, `base64offset`, `utf16le`/`utf16`/`utf16be`/`wide`, `windash`) rewrite the pattern, then the final comparator runs. Transforms follow the canonical SigmaHQ model (the pattern is encoded, e.g. the field is checked for `base64(value)`), which is what real SigmaHQ rules are authored against. Added `cidr` and numeric `gt`/`gte`/`lt`/`lte` comparators while reworking the parser
- **Sigma `|all` modifier had the wrong semantics**: it was implemented as "all whitespace-split words present in any order" rather than the SigmaHQ list quantifier. `|all` now flips the default OR over a value list into AND (every list element must match), and composes with modifier chains (e.g. `cmd|base64|contains|all`)

### Changed
- **Project overview now shows an Activity Overview instead of a logs-only timeline**: the project overview page (`/dashboard/projects/:id/overview`) replaced the "Logs Timeline (Last 24 Hours)" chart (log levels only) with the multi-signal Activity Overview, plotting logs, log errors, spans, span errors, detections and alerts over the same 24h window (toggle individual series from the legend). It reuses the existing custom-dashboard `activity_overview` fetcher via a new `GET /api/v1/dashboard/activity-overview` endpoint (org-membership + project-in-org scoped); no new storage or migration
- **Service-map p95 is now a true window percentile across all engines**: the service dependency map previously reported `MAX(duration_p95_ms)` from the per-bucket spans continuous aggregate, which overestimates (a p95 is not derivable by combining per-bucket p95s) and was only ever produced on TimescaleDB. Per-service health stats now come from a new `reservoir.getServiceHealthStats` computed directly from raw spans over the requested window on every engine: `percentile_cont` on TimescaleDB, `quantile(0.95)` on ClickHouse, and `$percentile` on MongoDB (approximate t-digest, Mongo 7.0+). ClickHouse and MongoDB service maps now carry real call/error/latency/p95 figures where they previously had none. The `spans_hourly_stats` / `spans_daily_stats` aggregates are unchanged and still back the dashboards
- **Trace and session IDs in the log search detail are theme-aware**: the expanded log row rendered them as hardcoded light-mode pills (`bg-purple-100` / `bg-teal-100`) that looked washed out in dark mode. The trace ID is now a link that opens the trace timeline (primary accent) with a separate filter button, and the session ID is a dark-safe filter button; both derive their colors from the design tokens

## [1.0.2] - 2026-06-22

A frontend correctness and security release from a comprehensive multi-agent frontend bug hunt (UI, logic, reactivity, leaks and security), plus a hardening of how the browser authenticates the live-streaming endpoints. The headline item is single-use stream tickets: the session token no longer travels in WebSocket/SSE URLs (where reverse proxies log it). One additive database migration (`049_stream_tickets`); otherwise a drop-in upgrade.

### Security
- **Session token no longer placed in WebSocket/SSE URLs**: browser `WebSocket` and `EventSource` cannot send an `Authorization` header, so the log live-tail (`/api/v1/logs/ws`), the SIEM events stream (`/api/v1/siem/events`) and the trace live-tail (`/api/v1/traces/stream`) previously carried the long-lived session token in the URL query string, where it is logged by proxies and servers. The client now mints a short-lived, single-use **stream ticket** via an authenticated `POST /api/v1/stream-tickets` and passes that ticket instead. Tickets live in the relational database (not Redis, so the mechanism is portable across the BullMQ and graphile queue backends), expire in 30s and are consumed on first use. The legacy `?token=` path still works for backward compatibility
- **Webhook channel secrets no longer rehydrated into the DOM**: editing a notification channel no longer pre-fills the bearer token / basic-auth password inputs with the stored secret; the fields stay empty with a "leave blank to keep current" hint and are only sent when the user types a new value
- **OIDC callback strips the session token from the URL** after reading it, so it no longer lingers in browser history, the referrer or logs
- **Admin pages enforce a client-side admin guard**: several admin views (user detail, usage, organization detail) loaded and could mutate data on mount without checking the admin role; they now redirect non-admins, and the admin section layout has a guard of its own
- **Removed a debug `console.log`** that leaked log message content and api-key metadata to the browser console on the error-detail page

### Added
- **Global 401 handler**: a single fetch interceptor installed at app startup clears local auth state and redirects to the login page (preserving the current path so the user lands back there after signing in) on any authenticated `/api/v1` 401 that is not an auth endpoint. Previously a revoked or expired session was only detected on a full dashboard remount, so a logged-out user could keep clicking around getting silent failures
- **`POST /api/v1/stream-tickets`** endpoint and `stream_tickets` table (migration 049) backing the stream-ticket auth described above

### Fixed
- **Stale-response races**: overlapping loads triggered by fast filter/pagination changes could let an older in-flight response overwrite fresher results. Added local request-sequence guards on the log search, traces list, error groups, SIEM incidents, monitor detail/list, custom-dashboard panels and alert-preview views
- **API client error handling**: error-branch `response.json()` calls are guarded so a non-JSON error body (reverse-proxy 502/HTML, empty `204`) no longer throws a `SyntaxError` that masks the real HTTP failure (auth, admin and exceptions clients)
- **Locale-stable formatting**: user-facing dates and numbers now use explicit `en-US` formatting across the status pages, members, project settings, traces, metrics, search and notification-channel views; alert-history timestamps no longer label UTC values as if they were local time
- **Lifecycle and memory leaks**: component store subscriptions are auto-managed, a first-run shortcut-hint `setTimeout` is cleared on unmount, and chart instances are disposed, so navigating away no longer leaves timers, listeners or subscriptions behind
- **Svelte 5 reactivity and assorted UI fixes**: the trace detail page reloads when navigating between traces; the api-key DSN preserves an `http://` scheme for non-TLS deployments; the "View Error Group" action navigates with a param the target page actually reads; SigmaSync no longer crashes when a commit hash is absent; the toaster follows the app theme; the delete-organization confirm is disabled while in flight; PII masking rules require a regex or field names; numeric monitor inputs guard against `NaN`; and the audit-log resource cell no longer renders a literal escape sequence
- **ClickHouse**: materialized-view backfills now run once instead of on every startup

### Notes
- Left intentionally unchanged: storing the session token in `localStorage` (a disputed, low-severity finding). Moving it to an httpOnly cookie would trade XSS token-theft for CSRF surface and a full auth-model overhaul without a clear net win; the high-leverage XSS defenses (CSP, output sanitization, auditing the few `{@html}` sites) are tracked separately

## [1.0.1] - 2026-06-19

A security and correctness release from a comprehensive, multi-engine bug audit of the 1.0 line. The headline items are two cross-tenant data-exposure fixes that were live in 1.0.0, alongside a broad sweep of detection, ingestion, storage, alerting and frontend correctness fixes. No database migrations; this is a drop-in upgrade. The storage-layer fixes were validated against real ClickHouse and MongoDB (and TimescaleDB), and CI now runs the MongoDB reservoir integration suite.

### Security
- **Cross-tenant log exposure via the WebSocket live-tail** (`GET /api/v1/logs/ws`): the handler validated only the session token and then streamed whatever `projectId` the client passed, never checking project/organization membership, so any authenticated user could live-tail any project's logs by supplying its id. It now enforces the same `verifyProjectAccess` membership check as the REST query routes (regression test added). Was live on the 1.0.0 line
- **Cross-tenant leak of notification-channel secrets**: `GET /notification-channels/alert-rules/:id` and `/sigma-rules/:id` returned the channel `config` verbatim (including webhook `auth` tokens/passwords) with no membership check. They now resolve the rule's organization, require membership, and scope the read to that org
- **PII masking fail-open**: `maskText` skipped all content rules for pure-alphanumeric strings, so a separator-less credit-card number (e.g. `4111111111111111`) was stored unmasked. The all-alphanumeric early-exit is removed; only too-short strings are skipped
- **OIDC account-takeover**: linking an external identity to an existing local account by email now requires the provider to assert the email is verified (`email_verified === true`), preventing takeover via an unverified IdP email; LDAP is treated as authoritative
- **Cross-tenant `?projectId` / association gaps** closed: the correlation batch-identifiers endpoint now intersects the requested project with the caller's accessible projects (and requires read access); status-incident and scheduled-maintenance creation, organization-default channels, and alert/sigma/monitor channel associations now validate that the project/channels belong to the caller's organization
- **Session invalidation**: disabling a user, resetting their password, and changing a user's admin role now invalidate the cached session (previously the cached profile stayed valid for up to the cache TTL); the frontend logout now revokes the server-side session token instead of only clearing local state
- **Hardening**: emails are stored and compared case-insensitively across registration/login/profile-update; the global `CACHE_TTL` override no longer clamps semantic TTLs (sessions, OIDC state, settings); the webhook envelope id is validated as a UUID; SigmaHQ category sync matches on a directory boundary; OTLP trace/span ids of invalid length are rejected

### Security
- **Dependency security updates, third wave** (Dependabot): two further advisories resolved to their patched releases. The direct dependency `nodemailer` is bumped from `^8.0.9` to `^9.0.1` (GHSA-p6gq-j5cr-w38f, HIGH): the message-level `raw` option bypassed `disableFileAccess`/`disableUrlAccess`, enabling arbitrary file read and full-response SSRF in the delivered message; our SMTP senders only use standard `createTransport`/`sendMail` fields and never pass `raw`, but the dependency is patched regardless. The transitive `undici` (pulled in only by `jsdom` in the frontend test toolchain) is pinned via the root pnpm `overrides` to `>=7.28.0 <8` (GHSA-vmh5-mc38-953g HIGH, TLS certificate validation bypass via dropped `requestTls` in the SOCKS5 `ProxyAgent`; GHSA-pr7r-676h-xcf6 MEDIUM, cross-user information disclosure via shared-cache whitespace bypass), resolving to `7.28.0` and staying on the 7.x line `jsdom@29` expects. No vulnerable version remains in `pnpm-lock.yaml`

### Fixed
- **ClickHouse "Query with id = ... is already running" under concurrent queries** (#213 regression): the request-context propagation derived the ClickHouse `query_id` deterministically from `requestId + operation`, so two same-operation queries running concurrently within one request reused the same id and ClickHouse rejected the second. The `query_id` now keeps the request id + operation as a readable prefix (correlation is also carried in the SQL `log_comment`) and appends a random suffix so every query is unique. ClickHouse-only
- **Sigma condition operator precedence**: `parseExpression` folded AND/OR strictly left-to-right, so `a or b and c` evaluated as `(a or b) and c`. AND now binds tighter than OR, matching the Sigma spec
- **Infinite loop on ingestion**: a custom identifier pattern that can match the empty string (e.g. `\d*`) no longer hangs the worker (zero-width-match guard plus a forced global flag)
- **Trace summary races**: `upsertTrace` is now race-free on TimescaleDB (single atomic `INSERT ... ON CONFLICT`) and ClickHouse (the summary is recomputed from the spans table instead of read-modify-write), so concurrent span batches no longer lose span counts
- **ClickHouse**: added the missing `session_id` column (was written and filtered on but did not exist), parse zone-less datetimes as UTC, report the true latest value in the metrics overview (was the average) with NaN guards
- **MongoDB**: `deleteMetricsByTimeRange` only deletes the matched metrics' exemplars (was all exemplars in the window); the metrics overview sorts before `$last`; metadata `distinct` no longer drops numeric/boolean values; `ingestReturning` returns the rows that did land on a partial bulk-write failure
- **Rate-of-change alerts**: the baseline now applies the rule's metadata filters (previously only the current rate did, deflating the deviation ratio), and a `minBaselineValue` of 0 is honored instead of defaulting to 10
- **Dashboards**: personal dashboards are scoped to their creator (no longer readable/editable by any org member); `metric_stat` sums across buckets for sum/count aggregations; top-error percentages are computed against the true total; the capability usage page renders a zero limit as fully restricted, not unlimited
- **Pagination/counts**: admin organization/project search counts apply the search filter; correlation lookups report the true total; the ClickHouse trace error-rate uses a consistent denominator; `getTopServices` honors the `to` bound
- **Live tail**: SSE polling bypasses the 60s query cache and guards against overlapping polls; the live-tail WebSocket URL works behind a reverse proxy; the traces and search live tails no longer corrupt pagination or index-keyed row state
- **Infra/correctness**: BullMQ and graphile queue retry-attempt defaults are aligned; webhook deliveries can only be replayed from the terminal `dead` state (no double delivery); the audit flush buffer is bounded on persistent DB failure; alert-notification jobs are deduplicated by history id; admin org-role changes are restricted consistently with member removal; tenant-table updates in the log-pipeline and service-dependency queries are project-scoped

### Changed
- The reservoir storage abstraction gains `getTraceServices` (distinct trace services with no result cap) implemented on all three engines and used by the traces service, replacing the previous 10k-trace paging
- CI now provisions a MongoDB service for the reservoir integration suite, so all three storage engines are exercised on every run

### Notes
- Deferred to a follow-up (#255): Sigma compound field modifiers (`field|base64|contains` chains) and a true service-map p95 (needs a mergeable t-digest sketch in the continuous aggregate)

## [1.0.0-beta] - 2026-06-16

First beta of the 1.0 line. The headline work since 0.9.7 is the **tenant data isolation audit** that hardens every backend data-access path before the 1.0 stable cut, and the **metering + capability system** pair (#212, #214) that gives every organization usage measurement, feature gates and enforceable limits/quotas (ingestion, spans, storage) - the foundation for plan tiers without changing OSS behavior. A typed **lifecycle hooks** extension surface (#216) lands alongside it, letting operators observe, mutate or reject ingestion, query, alert-evaluation and webhook-dispatch without forking. A reusable **outbound webhook delivery** system (#218) also lands - HMAC signing, retry with backoff, a dead-letter queue and centralized SSRF protection - onto which every existing webhook sender is migrated, closing three unguarded `fetch` paths in the process. Two infrastructure features landed on the way there: end-to-end request-context propagation, and the groundwork for scheduled email digests (merged but disabled in this beta, see #154).

### Security
- **PII masking is now fail-closed at ingestion**: previously, if the masking step threw (rule compilation failure, malformed rule at evaluation time), the batch was stored **unmasked** with only a `console.warn` - silently violating the masking guarantee. `maskLogBatch` now reports per-record failures and the ingestion service rejects exactly those records before the reservoir write (whole batch if rule compilation itself fails); rejected records are reported back to the client in a new optional `rejected: [{ index, reason: 'pii_masking_failed' }]` field on the ingest response (`received` keeps its meaning; the field is omitted when empty, so existing clients are unaffected) and as `partialSuccess.rejectedLogRecords` on the OTLP logs endpoint. Every rejection increments an `ingestion.pii_rejected` metering counter and emits an internal platform log (no log content included). No unmasked data can reach any storage engine through `ingestLogs`
- **Cross-tenant log reads via unvalidated `?projectId` on the logs query API (authenticated)** (#228, audit #219): all 10 endpoints in `modules/query/routes.ts` accepted a `?projectId=` URL parameter and queried with it directly, without verifying it belonged to the authenticated API key's bound project. Because project UUIDs appear in dashboard URLs and client API calls, any valid API key could read **any** project's (and therefore any organization's) logs simply by passing a different `projectId`. Fixed with a shared `resolveQueryProjectId(request, reply, queryProjectId)` guard in `modules/auth/guards.ts` that returns `403` when the requested projectId does not match the key's project; session auth keeps using `verifyProjectAccess` (org-wide by current policy). Locked by `src/tests/isolation/query-isolation.test.ts`. The reported leak was present on the main line
- **Cross-tenant trace/span reads via the same pattern on the traces query API (authenticated)** (#228): the identical unvalidated-`projectId` flaw existed on 8 trace/span read endpoints in `modules/traces/routes.ts`, allowing cross-tenant trace and span reads. Fixed with the same `resolveQueryProjectId` guard and locked by `src/tests/isolation/traces-isolation.test.ts`. The metrics query API was already safe (it resolves the projectId from the key for API-key auth) and was not vulnerable
- **Application-layer scoping gaps on tenant-table queries (defense in depth)** (#228): a sweep of every tenant-table access path closed several queries that were missing an `organization_id` / `project_id` filter even though the surrounding route checked org membership: `pii-masking/service.ts updateRule` (pre-read SELECT now org-scoped), `siem/service.ts` `linkDetectionEventsToIncident` / `getIncidentDetections` / `enrichIncidentIpData` (now require and apply `organizationId`), `exceptions/service.ts` `getExceptionByLogId` / `getExceptionById` / `updateErrorGroupStatus` (now org-scoped, redundant post-read route checks removed), and `correlation/service.ts getLogIdentifiers` (now project-scoped). Session-auth routes across alerts, detection-packs, notification-channels, projects, correlation and pii-masking now Zod-validate `organizationId` as a uuid instead of a raw cast, and the `custom-dashboards` personal-dashboard filter moved from in-memory into the SQL `WHERE`
- **Dependency security updates ahead of the 1.0 cut**: three flagged advisories in the dev/build toolchain are resolved by upgrading to their patched releases - `vitest` and `@vitest/coverage-v8` to `3.2.6` (GHSA on the Vitest UI server allowing arbitrary file read/exec), and the transitive `esbuild` (>= `0.28.1`) and `shell-quote` (>= `1.8.4`) pins bumped via the root pnpm `overrides` (esbuild Deno binary-integrity RCE; shell-quote newline-escaping). No vulnerable version remains in `pnpm-lock.yaml`. Supersedes the open Dependabot PRs
- **Dependency security updates, second wave**: a further batch of advisories surfaced right after the cut, all resolved to their patched releases. Direct dependencies bumped: `nodemailer` to `>= 8.0.9` (TLS certificate validation in OAuth2 token fetch, `List-*` header CRLF injection, and `jsonTransport` file/url access bypass), `vite` to `>= 6.4.3` (`server.fs.deny` bypass on Windows alternate paths plus the bundled `launch-editor` NTLMv2 hash disclosure), `js-yaml` to `>= 4.2.0` (quadratic-complexity DoS in merge-key handling), and `protobufjs` to `>= 7.6.3` (schema-derived names shadowing runtime properties). Transitive pins added/raised via the root pnpm `overrides`: `form-data` (`>= 4.0.6`, multipart field-name CRLF injection), `@opentelemetry/core` (`>= 2.8.0`, unbounded memory in W3C Baggage propagation) and `vite` (forced repo-wide so no `6.4.2` lingers transitively). No vulnerable version remains in `pnpm-lock.yaml`

### Added
- **Capability usage vs plan limits on the usage page**: the settings usage page gains a "Plan limits" section that shows current consumption against each configured capability limit as a progress bar. A new `GET /api/v1/usage/capabilities` endpoint (`packages/backend/src/modules/metering/capability-usage.ts`) joins live usage to the configured cap for every measurable capability: resource counters (`alerts.max_rules`, `notifications.max_channels`, `apikeys.max`, `sigma.max_active_rules`, `dashboards.max_custom`) reuse the same COUNT logic as enforcement (so API-key counts still join through projects), and consumption quotas (`ingestion.max_events_monthly`, `ingestion.max_bytes_monthly`, `storage.max_bytes`, `tracing.max_spans_monthly`) reuse the QuotaEvaluator's month-to-date / latest-snapshot semantics. Boolean gates and `audit.retention_days` (a config ceiling, not a usage reading) are excluded. Bars are color-coded (green < 80%, amber 80-99%, red >= 100%) and a null limit renders as "Unlimited" rather than a percentage, so OSS defaults read correctly
- **Audit log primitive: typed actions, actor types, outcomes and per-org retention** (#217): the audit log grows from a free-string event sink into a structured security primitive. A canonical action registry (`packages/backend/src/modules/audit-log/actions.ts`, 70 actions across 13 families like `org.*`, `apikey.*`, `rule.*`, `auth.*`, `data.*`) is now the single source of truth: actions are a TypeScript string-literal union so typos fail to compile, and the audit category is derived from the registry instead of being hand-passed at every callsite. A new `auditLogService.record()` API reads organization, actor (user/apiKey/system), IP and user agent from the request context (`@logtide/shared/context`) so callsites only state the action and target; it supports recording atomically inside a caller's transaction (`{trx}`), awaited fire-and-safe inserts that never fail the request (default), and the existing flush buffer for high-volume access logging (`{buffered}`). All 57 legacy `log()` callsites across 15 modules were converted and the legacy API deleted; new coverage lands for notification channels, custom dashboards, log pipelines, webhook delivery replay, the invitation lifecycle, profile updates and, notably, failed local logins (`auth.login_failed` with `outcome: 'failure'`, previously not recorded at all). Migration 048 adds nullable `actor_type`/`actor_id`/`outcome` columns to the compressed `audit_log` hypertable (additive only; legacy rows are normalized at read time via COALESCE, so old data filters correctly as user/success). The query API and CSV export gain `actorType` and `outcome` filters and the new columns; `GET /audit-log/actions` returns the full typed catalog plus historical names. Because actors now come from the request context, API-key access to query endpoints is audited too (previously only session users were). Per-org audit retention: `organizations.audit_retention_days` (1-3650 days, NULL = keep forever, the default) is editable from the admin organization page next to log retention, audited as `org.retention_updated`, and enforced by a daily cleanup that runs with the existing 2 AM retention job. The audit page in settings gains actor-type, outcome and time-range filters plus actor/outcome badges in the table
- **Test debt paid down (WS5)**: the six backend coverage exclusions are gone: `query/websocket.ts`, `monitoring/checker.ts`, `custom-dashboards/panel-data-service.ts` (all 13 panel fetchers, integration style), `sigma/sync-service.ts`, `siem/geolite2-service.ts` and `siem/ipsum-service.ts` are now tested and counted with the 80% thresholds still enforced. The 12 previously untested `@logtide/shared` Zod schemas (including `logSchema`, `ingestRequestSchema`, `alertRuleSchema`) gain dedicated tests, CI now runs the shared and frontend unit suites alongside the backend, and frontend component testing is enabled (Svelte 5 + testing-library) with first coverage on the critical SIEM and identifier badge components
- **Frontend unit test harness + traces E2E journey** (WS4 gap closure): vitest is now wired in `packages/frontend` (first tests cover the extracted `lib/utils/trace-tree.ts` span waterfall logic), the trace detail span panel gains a span id copy button, and a dedicated Playwright journey (`tests/traces.spec.ts`) covers the trace list, service/error filters, waterfall expand/collapse, span panel and the bidirectional trace/log correlation, seeding real spans through the OTLP traces endpoint
- **after-* lifecycle hook phases** (#216 follow-up): `afterIngest` (batch counts and rejection reasons, no log content), `afterAlertTriggered` (post-persist trigger facts for both threshold and rate-of-change paths) and `afterWebhookDispatch` (per delivery attempt result, queued and sync paths alike). Fire-and-forget semantics: handler errors are logged and never block or mutate the operation, contexts are frozen read-only snapshots, and `hasHandlers` guards keep the no-handler hot path at zero overhead. Registered via the same `HOOKS_MODULES` mechanism as the before-* phases; documented in `https://logtide.dev/docs/lifecycle-hooks/`
- **Capability enforcement completed across resource creation** (#214 follow-up): the previously defined but unenforced `notifications.max_channels` and `apikeys.max` limits are now enforced at channel/key creation (API keys counted org-wide across all projects of the organization), and two new limit keys land with enforcement: `sigma.max_active_rules` (checked on rule enable, single import, and SigmaHQ sync, where the whole batch is pre-checked so a partial sync never applies) and `dashboards.max_custom` (dashboard creation, personal dashboards included in the count). All defaults stay unlimited for self-hosted OSS; per-org caps are set in the admin entitlements editor, which picks the new keys up automatically since it enumerates the registry. `assertWithinLimit` gains an `adding` parameter for bulk pre-checks, with a `(current+adding/limit)` error message for bulk violations
- **Ingestion health visibility for admins**: a new instance-admin endpoint `GET /api/v1/admin/stats/ingestion-health` aggregates the last 24h of the new ingestion health counters (`ingestion.pii_rejected`, `ingestion.detection_enqueue_failed`, `ingestion.exception_enqueue_failed`, `ingestion.identifier_failed`, recorded as non-billed `metering_events`) plus SIEM enrichment availability (GeoLite2/IPsum status), surfaced as an "Ingestion health (24h)" card on the admin dashboard that highlights in red when failures occurred. Sigma-detection and exception-parsing job enqueues now retry once on failure and, if the retry also fails, record the counter and an internal error log instead of failing silently - for a SIEM a silently dropped detection job is fail-open, so it must be loud
- **Tenant isolation audit, test suite and CI tripwires** (#228, #219): a living audit document at `https://logtide.dev/docs/tenant-isolation/` (tenancy model, table taxonomy, per-path inventory, findings, contributor checklist), a dedicated isolation test suite at `packages/backend/src/tests/isolation/` (the `createIsolatedTenants` fixture plus per-area tests for query, traces, crud, api-key auth, audit-log, metering and the current org-wide-session policy) that runs in CI, a static tripwire `scripts/check-tenant-scoping.ts` (npm `check:tenant-scoping` / `report:tenant-scoping`) that flags Kysely queries on tenant tables lacking org/project scoping and fails the CI typecheck job on new unscoped sites, with known-OK exceptions content-keyed in `scripts/tenant-scope-allowlist.json`, an opt-in runtime Kysely guard `database/tenant-scope-guard.ts` (`TENANT_GUARD=1`) for targeted audit runs, and a `.github/pull_request_template.md` carrying a tenant-safety checklist. The codified model: organization is a hard boundary for everyone, API keys are project-scoped, session users are org-wide by current policy (per-project RBAC is a documented future extension point, not yet enforced)
- **Scheduled email digest reports - groundwork, disabled** (#209, part of #154): the foundation for periodic email summaries of log activity. **This feature is intentionally disabled in 1.0.0-beta**: it is still incomplete (only log volume is summarized - no error groups, security or uptime sections, no HTML layout - and there is no UI to configure it), so the worker leaves the scheduler unregistered and no digests are sent. The service, schema and tests are merged so the remaining scope can be finished under #154. What landed: New `digest_configs` table (one per organization: daily/weekly frequency, delivery hour `0-23`, `delivery_day_of_week` required for weekly, enabled flag, with CHECK constraints enforcing all of it) and `digest_recipients` table (per-recipient subscription state with a 32-byte URL-safe opaque `unsubscribe_token`, supporting both internal users via `user_id ON DELETE SET NULL` and external email-only recipients). A new `ICronRegistry` abstraction on the queue layer (`registerCronJobs`, called once at worker startup) with native-cron implementations for both BullMQ (`repeat.cron`) and Graphile (`parsedCronItemsFromCrontab`); a `DigestScheduler` that reads active configs at boot and registers stable `digest:{organizationId}` cron jobs (so restarts don't duplicate schedules); and a `DigestGeneratorService` that computes log volume from the `logs_hourly_stats` continuous aggregate, derives a period-over-period trend (`+3,000 (+25.0%)`, `+5,000 (new activity)`, `no change`), sends a "quiet period" message for empty orgs rather than skipping, and reuses the existing nodemailer SMTP path with a unique unsubscribe link per recipient
- **Request context propagation across HTTP, jobs and the DB layer** (#222, closes #213): a new AsyncLocalStorage-backed `RequestContext` primitive in `@logtide/shared/context` (with `run` / `enterWith` / `with` / `runAsSystem`, serialize/deserialize for queue payloads, and a `fetchWithContext` helper that injects `X-Logtide-Request-Id` on outbound HTTP). A Fastify plugin establishes the context right after auth resolves (org, project, user/apiKey, requestId, ip, ua); BullMQ producers transparently piggy-back `_ctx` on payloads and consumers wrap processors in `context.run` / `runAsSystem`, and 7 cron callbacks run under `runAsSystem('cron:<name>')`. The backend `pg.Pool.query` and `pool.connect()` are patched to prepend a `/* req=... */` SQL comment so requests are traceable in slow-query logs and `pg_stat_activity`, and each reservoir engine injects the same correlation in its native form (Timescale SQL comment, ClickHouse `query_id` + `log_comment`, MongoDB `$comment`). `@logtide/shared` exposes the public context API and a `@logtide/shared/context` subpath
- **Migration 044 `digest_email_reports`**: creates the `digest_configs` and `digest_recipients` tables and their lookup indexes (see the digest feature above). Numbered 044 after the prefix-collision fix below
- **Resource usage metering per organization and project** (#212): a storage-agnostic way to record and aggregate consumption, surfaced as a "Usage" section in the dashboard. A new `metering_events` TimescaleDB hypertable (on the control-plane DB) is fed by a non-blocking, loss-tolerant in-process `MeteringRecorder` that buffers `metering.record(...)` calls and batch-inserts on a size threshold, a flush interval, and on graceful shutdown - dropping under back-pressure rather than blocking the request path, since metering is measurement not audit. The first recording site is log ingestion, which records `logs.ingested.bytes` and `logs.ingested.events` fire-and-forget after `reservoir.ingestReturning()` (so OTLP log ingestion is metered too, guarded by `organizationId`). `MeteringService.aggregate` does query-time grouping by type, project or UTC-day (no continuous aggregates, since metering is one low-volume row per batch), always organization-scoped. Read APIs: `GET /api/v1/usage` (membership-guarded, grouped totals/series) and `GET /api/v1/usage/breakdown`, which answers "what is being ingested" by metering type, by project (with the project name resolved), and - through the reservoir abstraction so it works on any storage engine - by service and by log level. Frontend: a Usage page under Settings for org members plus a read-only admin view with an organization picker, each showing totals, a daily series, and the by-type / by-project / by-service / by-level breakdowns. Tunable via `METERING_ENABLED`, `METERING_FLUSH_INTERVAL_MS` and `METERING_FLUSH_MAX_BUFFER`. Deliberately deferred to follow-ups: TimescaleDB continuous-aggregate optimization, the `spans.ingested` / `metrics.cardinality` recording sites, and the per-project `storage.snapshot` site (the reservoir exposes no per-project byte stats today). Quota enforcement is not part of this work and lands with the capability system (#214)
- **Migration 045 `metering_events`**: creates the `metering_events` hypertable (columns `time`, `organization_id`, `project_id`, `type`, `quantity`, `metadata`) plus its `(organization_id, type, time)` and `(organization_id, project_id, time)` indexes
- **Capability system: per-organization feature gates, static limits and usage quotas** (#214): a typed capability registry (`packages/backend/src/capabilities/registry.ts`) is the single source of truth for 12 initial capabilities across three kinds - boolean gates (`auth.sso`, `detection.advanced`, `audit.enabled`, `isolation.dedicated`), static numeric limits (`alerts.max_rules`, `notifications.max_channels`, `apikeys.max`, `audit.retention_days`) and metered usage quotas (`ingestion.max_bytes_monthly`, `ingestion.max_events_monthly`, `storage.max_bytes`, `tracing.max_spans_monthly`). All defaults are OSS-permissive (booleans enabled, limits/quotas unlimited), so self-hosted behavior is unchanged until an operator sets a cap. Per-org overrides live in the new key-value `organization_entitlements` table (migration 046); a cache-backed `DbCapabilityResolver` (5-min defensive TTL, fail-open on DB errors, invalidated on admin writes) merges rows over registry defaults and is swappable via `setCapabilityResolver` so a hosted distribution can source entitlements from subscription state without patching core. Enforcement: `assertCapability` (403 `CapabilityError`), `assertWithinLimit` (403, wired into alert-rule creation as the first real consumer) and `assertWithinUsageQuota` (429 `QuotaExceededError`, hard-blocks log ingestion and OTLP span ingestion). Usage quotas are joined to #212 metering by a periodic in-process `QuotaEvaluator` (configurable via `QUOTA_EVALUATOR_ENABLED` / `QUOTA_EVALUATOR_INTERVAL_MS`, default 60s) that reads month-to-date `MeteringService.aggregate` totals for orgs with at least one non-null quota cap and maintains an in-memory over-quota flag cache, so the ingestion hot path never touches the DB for quota checks; enforcement short-circuits on a null (unlimited) limit, which doubles as the stale-flag defense when an admin lifts a cap. The global error handler now surfaces a machine-readable `code` (e.g. `capability.alerts.max_rules.limit_reached`) on 4xx responses. Read API `GET /api/v1/capabilities` returns the merged set for members (UI gating); admin `GET`/`PUT /api/v1/admin/organizations/:id/entitlements` manage per-org overrides with registry-shape validation and audit logging, surfaced in a new "Entitlements" card on the admin organization page (boolean switches + numeric caps, empty = unlimited). Known limitations: `storage.max_bytes` and `tracing.max_spans_monthly` are wired end-to-end but never trip until #212 adds the deferred `storage.snapshot` and `spans.ingested` recording sites; `limit_value` is INTEGER (caps byte quotas at ~2.1 GB, BIGINT follow-up tracked)
- **Span and storage metering recording sites** (#212 follow-up): span ingestion now records `spans.ingested` (count, fire-and-forget after the reservoir write), which activates the `tracing.max_spans_monthly` quota end-to-end. A new daily `StorageSnapshotJob` (config `STORAGE_SNAPSHOT_ENABLED` / `STORAGE_SNAPSHOT_INTERVAL_MS`, default 24h) records a persisted `storage.snapshot` event per (organization, project) estimating stored bytes as the *logical bytes ingested within the organization's `retention_days` window* - engine-agnostic by design (never scans the reservoir; ignores compression and manual deletions), which activates `storage.max_bytes`. The capability quota evaluator now reads `point_in_time` quotas from the LATEST snapshot per project (new `MeteringService.latestPointInTime`) instead of summing snapshot history. Usage pages (member + admin) gain a "Current storage (estimated)" stat and a daily storage trend (new `GET /api/v1/usage/storage`); the gauge is excluded from the summed byType breakdown. Estimate caveat: organizations with pre-metering data under-estimate storage until `retention_days` of metering history accumulates (self-healing, typically 90 days)
- **Lifecycle hooks at ingestion, query, alert evaluation and webhook dispatch** (#216): a small, typed set of named extension points (`beforeIngest`, `beforeQuery`, `beforeAlertEvaluation`, `beforeWebhookDispatch`) in `packages/backend/src/hooks/`, no-op in OSS (nothing registered by default, a `hasHandlers` guard keeps the hot paths at zero overhead). Handlers run sequentially in registration order, receive a typed per-phase context (`HookContextMap`) with documented mutable fields (ingest `records` - with automatic realignment of downstream consumers when records are filtered, query `params` - which drive the cache key, webhook `headers`/`body` - while `url` stays readonly so SSRF-validated config can't be sidestepped), and may abort the operation by throwing `HookRejectionError(code, message, statusCode)`, surfaced by the global error handler like capability errors; unexpected hook errors fail closed (HTTP 500, original error chained via `Error.cause` in server logs; the global error handler strips all internal detail from 5xx so the client receives `{ statusCode: 500, error: 'Internal Server Error' }` with no code field), except in the alert loop where a failing hook skips only that rule and the batch continues. Both webhook paths (notification channels and the legacy alert `webhook_url`) are covered. Operators register handlers without forking via `HOOKS_MODULES` (comma-separated module paths default-exporting `(hooks, helpers) => void`, loaded at boot on server and worker, fatal on load failure); external `.mjs` modules receive `{ HookRejectionError }` as the second argument so they can produce clean 4xx rejections without importing backend internals - the loader passes the same class reference the registry uses for its `instanceof` check, so external modules can throw `new HookRejectionError(code, message, statusCode)` and get the intended 4xx rather than a generic 500; observe/mutate use cases that never throw are unaffected. Downstream distributions can also call `hooks.register()` in their own bootstrap with a direct `HookRejectionError` import. Contract documented in `https://logtide.dev/docs/lifecycle-hooks/`
- **Generic outbound webhook delivery infrastructure** (#218): a reusable `webhookDispatcher` (`packages/backend/src/modules/webhooks/`) that centralizes every outbound HTTP delivery behind one well-tested module instead of scattering retry/signing/SSRF logic per feature. Capabilities: optional **HMAC-SHA256 signing** (`X-Logtide-Signature: t=<unix>,v1=<hex>` over `<unix>.<body>` plus `X-Logtide-Timestamp`, timing-safe to verify, receiver snippet in `https://logtide.dev/docs/webhooks/`); **retry with exponential backoff** (`1s, 5s, 25s, 2m, 10m`, capped by `WEBHOOK_MAX_ATTEMPTS`, transient-only - network/timeout/5xx/429 - while other 4xx and SSRF blocks are terminal); a **dead-letter queue** modeled as `webhook_deliveries.status='dead'` rather than a separate table, listable and replayable from the dashboard; **SSRF protection** by reusing the existing `safeFetch` guard through a shared single-attempt `deliverOnce` primitive (which also runs the #216 `beforeWebhookDispatch` hook *before* serializing and signing the body, so hook header/body mutations reach the wire and are covered by the signature); **per-organization concurrency limiting** via an in-process semaphore plus a global cap (`WEBHOOK_PER_ORG_CONCURRENCY` / `WEBHOOK_GLOBAL_CONCURRENCY`, no new infrastructure); and a **bounded delivery log** (`WEBHOOK_DELIVERY_LOG_LIMIT` attempts per delivery, default 1000) exposed via an org-scoped API (`GET /api/v1/webhooks/deliveries` with a `status` filter, `GET .../:id` with its attempt log, admin-only `POST .../:id/replay`) and a "Webhook Deliveries" page under Settings. Retries are driven by the job re-enqueueing itself with a computed delay rather than backend-native retry, so behavior is identical on both queue backends (BullMQ and graphile-worker); deterministic job ids (`webhook-<sha256(org:eventType:eventId)>`, hashed because BullMQ forbids `:` in custom job ids) deduplicate upstream double-enqueues. All five existing webhook senders were migrated onto it (alert, error, monitor, incident and the notification-channel `WebhookProvider`) with no payload change; the error/monitor/incident paths previously used a bare `fetch` with **no SSRF guard**, so this closes three sibling gaps in the same class as GHSA-7v53-pw6r-99vj. The delivery API redacts `signingSecret`/`headers` from the row metadata it returns. Deliberately deferred: cross-instance per-org concurrency (the current limiter is per-process), connection-level IP pinning in `safeFetch` (an app-wide TOCTOU hardening task), and migrating the digest reports (#155) onto the dispatcher
- **Migration 047 `webhook_deliveries`**: creates the `webhook_deliveries` table (one logical delivery per enqueue: org/event/url, `status`, `attempt_count`, `max_attempts`, `next_attempt_at`, `last_error`, `metadata`) and the `webhook_delivery_attempts` child table (one row per HTTP attempt with status code, duration, response excerpt and error), plus their lookup indexes (see the webhook dispatcher above)

### Changed
- **OTLP log metadata shape** (WS4 gap closure): resource attributes now land under `metadata.resource` instead of being spread flat (log record attributes keep the flat namespace and win collisions there, while nothing is lost: the full resource set is always preserved under `resource`), and structured log bodies (kvlist/array) keep their decoded structure under `metadata['otel.body']` alongside the stringified `message`. Logs ingested before this change keep their old metadata shape
- **BREAKING: unified webhook event envelope** (#218 follow-up): every outbound webhook delivery now serializes to one envelope `{ id: "evt_<uuid>", type, version: 1, occurredAt, organizationId, projectId, data }` instead of four bespoke payload shapes. Event types are `alert.triggered` (anomaly alerts distinguished by `data.baseline_metadata`), `incident.created`, `error.detected`, `monitor.status_changed`, plus `channel.test` for channel test deliveries; the per-type `data` payloads keep their previous snake_case fields minus `event_type`/`timestamp` (now `type`/`occurredAt` on the envelope). Envelope and per-type data Zod schemas ship in `@logtide/shared` (`webhookEnvelopeSchema`, `parseWebhookEvent`); deliveries carry a new `X-Logtide-Event-Version: 1` header; HMAC signing is unchanged and covers the serialized envelope; the envelope id doubles as the dedup eventId when callers do not pass one. Channel test deliveries now carry the channel's real organization id end to end. Documented in `https://logtide.dev/docs/webhooks/`
- **Reservoir log query params now require `projectId`** (#228): `projectId` was optional on the reservoir `QueryParams` / `CountParams` / `AggregateParams` / `DistinctParams` / `TopValuesParams`, which is what allowed an unscoped log read to compile. It is now **required**, with an explicit `GLOBAL_SCOPE` sentinel for the handful of intentional platform-wide reads (e.g. admin's cross-org log counts in `admin/service.ts`). The `logs` table is `project_id`-scoped only (it has no `organization_id` column), so this is the enforcement point for that table

### Fixed
- **Sigma search by MITRE technique/tactic/tag always 500ed**: `searchByMITRETechnique`, `searchByMITRETactic` and `searchByTag` in the SigmaHQ sync service compared the `TEXT[]` columns with a `::jsonb` cast (`operator does not exist: text[] @> jsonb`), so the two API routes calling them failed on every request since they shipped. The queries now use proper text-array containment (`@> ARRAY[...]::text[]`) and are covered by regression tests (found while paying down the WS5 coverage debt)
- **Silent failures made visible across admin and monitoring UI**: the admin version check no longer claims "up to date" when GitHub is unreachable (it now shows a muted "version check unavailable" card, both on fetch failure and on a successful response with no release data); the monitoring page no longer swallows incidents/maintenance load errors in empty `catch {}` blocks (failures now render an inline error banner in the affected tab); GeoLite2/IPsum unavailability warns once per outage instead of spamming every lookup, re-arming after a successful reload
- **Weakened `getStats` date-filter tests strengthened**: three tests carried a stale "bug in the service" comment and zero-signal assertions (`toBeGreaterThanOrEqual(0)`) that could never fail; the underlying service was long since rewritten correctly on `reservoir.topValues`, so the tests now assert exact filtered counts and would catch a regression
- **Migration prefix collision that could break production migrate** (#229): two migration pairs shared a numeric prefix. Kysely sorts migration files alphabetically and validates already-recorded migrations against the sorted file list position-by-position, so the `042_*` pair was a live failure for any database deployed between Apr 18 and Apr 21 (it recorded `042_project_data_availability` before `042_digest_email_reports` existed); the `037_*` pair worked only by luck because alphabetical order happened to match merge order. Fixed by renaming `042_digest_email_reports.sql` to `044_digest_email_reports.sql` and `037_monitor_notification_channels.sql` to `037a_monitor_notification_channels.sql`, plus an idempotent pre-migration repair (`src/database/migration-repair.ts`) that renames the matching `kysely_migration` rows on already-applied databases (bumping the 044 timestamp so kysely's `(timestamp, name)` sort matches the new file order). A new vitest CI guard rejects future duplicate numeric prefixes. Verified end-to-end on both a freshly recreated schema and a database seeded into the pre-fix state
- **`DELETE /api/v1/sigma/rules/:id` returned 500 instead of 404 for a missing or cross-org rule** (#229): the service's `'Sigma rule not found'` throw fell through to a generic 500. It now maps to `404`, and `404` was added to the route response schema (enforced by typecheck). The `PATCH` toggle already behaved correctly because `toggleSigmaRule` returns `null` rather than throwing
- **Custom-dashboard update/delete returned 500/204 instead of 404 for a missing or cross-org id** (#229): `CustomDashboardsService.update` used `executeTakeFirstOrThrow`, surfacing kysely's `NoResultError` as a 500; it now uses `executeTakeFirst` and throws an explicit `'Dashboard not found'` mapped to `404`. `CustomDashboardsService.delete` silently returned a `204` no-op for an id the caller couldn't see; it now throws `'Dashboard not found'` mapped to `404`. None of these leaked or mutated another tenant's data (the scoping already prevented the operation); this only corrects the HTTP status
- **API-key `last_used` write amplification on hot keys** (#222, bonus fix): every authenticated request updated `api_keys.last_used`, producing ~100 updates/sec on a single row under load. The update is now debounced to at most once per 60s per key, eliminating the contention on that row. Pre-existing bug surfaced during context-propagation load validation

## [0.9.7] - 2026-06-03

### Security
- **SSRF in alert/Sigma webhook delivery via the legacy delivery path (authenticated)** (GHSA-7v53-pw6r-99vj, CWE-918): the 0.9.6 SSRF hardening added the centralized `utils/ssrf-guard.ts` guard and wired it into the HTTP/TCP monitors and the `WebhookProvider`, but the actual alert/Sigma webhook *delivery* path was left on the old inline filter. `sendWebhookNotification` in `queue/jobs/alert-notification.ts` (reached by the `alert-notifications` BullMQ worker for threshold, rate-of-change and Sigma-rule alerts) still ran a bare `fetch(webhook_url, …)` guarded only by a string-based `isPrivateIP()`. That check was bypassable: any non-dotted-quad hostname returned `false` (no DNS resolution), so a domain whose A record points at `127.0.0.1` / `169.254.169.254` / an internal host passed the filter and the resolved internal address was then connected; the bare `fetch` used the default `redirect: 'follow'`, so a public host that `302`s to an internal URL was followed straight there; and CGNAT (`100.64.0.0/10`), IPv6, IPv4-mapped IPv6, `0.0.0.0/8` and `198.18.0.0/15` were not covered. An authenticated org owner/admin who can create a webhook notification channel could therefore use the backend as a blind SSRF probe against internal services and cloud metadata, with a partial read-back oracle since a non-2xx internal response body was spliced into the alert-history error message. The guarded "Test" button already blocked the same URLs, confirming this as an incomplete-fix sibling-gap. Fix: `sendWebhookNotification` now routes delivery through `safeFetch(url, init, { allowPrivate: config.MONITOR_ALLOW_PRIVATE_TARGETS })`, exactly as `WebhookProvider` does (DNS resolution + per-redirect-hop revalidation + full IPv4/IPv6 private/reserved range coverage), mapping `SsrfBlockedError` to the existing "private/internal addresses are not allowed" error. The inline `isPrivateIP`/`BLOCKED_HOSTS` filter and the bare `fetch` are removed, and blocked targets are now rejected before the response body is read (closing the read-back oracle). The `MONITOR_ALLOW_PRIVATE_TARGETS` opt-in still lets self-hosted deployments target internal endpoints. Reported by tonghuaroot

## [0.9.6] - 2026-06-01

### Changed
- **Frontend now runs as a full SPA on `adapter-node`** instead of doing SSR with client hydration. A single `export const ssr = false` in the new root `+layout.ts` cascades to every route, so the server only ships the empty app shell and the client renders from scratch. Eliminates the entire class of hydration mismatch bugs that had been accumulating across login, register, invite, public status page, the `/auth/callback` page and the various dashboard subpages, each previously patched with its own per-route `ssr = false`. Server load functions and the Node runtime are untouched (the adapter, API proxying, env vars, BullMQ etc. keep working exactly as before); there are no `+page.server.ts` / `+layout.server.ts` files in the repo today so nothing had to change semantically on the server side. UX tradeoff: the public status page at `/status/[orgSlug]/[projectSlug]` now flashes the empty shell for one paint before the JS hydrates, which is acceptable for an authenticated-by-default product but should be revisited if SEO on the status page becomes a goal (a single-line override `export const ssr = true` in that page's `+page.ts` puts it back on SSR without affecting anything else)
- **Removed 22 redundant route-level `ssr = false` declarations** (`dashboard/+layout.ts`, `dashboard/admin/+layout.ts` and 20 `+page.ts` files across landing, login, register, onboarding, invite, status, auth callback and the dashboard search / metrics / alerts / monitoring / projects / sessions / settings subtrees) that had been added one by one as each page hit a hydration bug. The new root-level cascade makes them all dead config; deleting them removes the temptation to copy the pattern into new routes

### Fixed
- **Infinite skeleton spinner on `/dashboard/search`, `/dashboard/traces` and `/dashboard/metrics`** when no project in the org had its data-availability flag set, typically right after a user deleted the only projects that had been ingesting. The filter logic at `search/+page.svelte:441-444` (and the identical pattern at `traces/+page.svelte:142-145` and `metrics/+page.svelte:90-93`) read `const logsProjectIds = availability?.logs` and then branched on `logsProjectIds ? filter : fallback`. When `getProjectDataAvailability` legitimately returned `{ logs: [] }` the empty array took the truthy branch (`[]` is truthy in JS) and `[].includes(p.id)` excluded every project, so the displayed project list was empty, `loadLogs()` never fired, and `hasLoadedOnce` stayed `false` so the `SkeletonTable` rendered forever. Fix: guard the truthy branch with `logsProjectIds && logsProjectIds.length > 0` so an empty availability response falls back to "show all projects" exactly like the API-failure path (`.catch(() => null)`) already does. The 0.9.4 backend optimization that introduced the cached availability flags is unaffected; this is purely a frontend null-vs-empty conflation. Logs of already-hard-deleted projects on the TimescaleDB engine remain unrecoverable due to `ON DELETE CASCADE` on `logs.project_id` (tracked separately under the soft-delete projects epic)
- **OIDC login failed against issuer-identifying providers (e.g. Authelia) because the `iss` callback parameter was dropped** (#233, #234): the OIDC callback handler extracted only `code` and `state` from the provider redirect and rebuilt the callback URL from just those two, discarding everything else. Providers implementing RFC 9207 (OAuth 2.0 Authorization Server Issuer Identification) append `iss` to the redirect and `openid-client`'s `authorizationCodeGrant()` validates it, so the token exchange failed with "issuer parameter missing" and login never completed. The Fastify callback route now forwards the full `request.query` through `handleOidcCallback` into the provider, which replays every parameter onto the callback URL handed to the token exchange (so `iss`, `session_state`, etc. survive); the required `code`/`state` are always re-asserted from the validated values. Duplicated/array-valued query params are collapsed to a single value with `searchParams.set` instead of being appended, since OIDC authorization-response params are single-valued per RFC 6749 / RFC 9207, avoiding a malformed URL with duplicate `iss`/`code` reaching `authorizationCodeGrant`. Covered by new tests across the route, service and provider layers, including the array-collapse and undefined-param branches

### Security
- **Cross-tenant project access via unvalidated `projectId` (authenticated)**: several routes accepted both an `organizationId` and a `projectId`, verified the caller was a member of the organization, but never verified that the supplied project actually belonged to that organization. Since project UUIDs are normal identifiers that appear in dashboard URLs and client API calls, a user could pair their own `organizationId` (membership check passes) with a victim's known `projectId` and reach another tenant's data. Confirmed on four handlers: `POST /api/v1/alerts/preview` returned `sampleLogs` (time, service, level, message, trace ID) from the foreign project; `POST /api/v1/alerts` and `POST /api/v1/monitors` let a rule/monitor be scoped to a foreign project (the monitor case also surfaces on the victim's public status page, which renders by `project_id`); and `GET`/`DELETE /api/v1/sourcemaps` let a member list or **delete** another tenant's source maps. Fix: a shared `projectsService.projectBelongsToOrg(projectId, organizationId)` helper (single `projects` lookup filtered on both `id` and `organization_id`) is now enforced right after the existing membership check on each of those routes, returning `403` when the project is foreign. The alert/monitor *update* paths don't accept a `projectId` and the custom-dashboards panel pipeline already had an equivalent `ensureProjectInOrg` guard at its choke point, so no change was needed there. Regression tests cover each handler
- **Server-side request forgery (SSRF) and internal port scanning via monitors and webhooks (authenticated)**: HTTP/TCP uptime monitors and webhook delivery executed user-supplied targets from the backend's network with no meaningful destination validation. Monitor creation only checked that an HTTP target started with `http(s)://` and that a TCP target contained `:`; `checker.ts` then called `fetch(target, { redirect: 'follow' })` and `createConnection({ host, port })`, so a registered user could point a monitor at `http://169.254.169.254/…`, `http://127.0.0.1`, `10.0.0.0/8`, etc. and use the sanitized up/down result and timing to probe internal services. The webhook provider had only literal-string private-IP filtering (no DNS resolution, incomplete IPv6, followed redirects), leaving DNS- and redirect-based bypasses open. Fix: a centralized outbound guard (`utils/ssrf-guard.ts`) resolves hostnames and rejects loopback, private, link-local (incl. `169.254.169.254` cloud metadata), CGNAT (`100.64.0.0/10`), multicast and reserved IPv4/IPv6 ranges (including IPv4-mapped IPv6 and ULA/`fc00::/7`, link-local `fe80::/10`). TCP checks resolve-then-pin the socket to the validated address (closing DNS-rebinding between validation and connect); HTTP checks and webhook delivery follow redirects manually and revalidate every hop instead of `redirect: 'follow'`. The guard runs both at monitor create/update time (immediate `400` feedback) and at execution time (authoritative, returns a `blocked` result). Private/internal targets are **denied by default**; self-hosted deployments that legitimately monitor internal services can opt back in with `MONITOR_ALLOW_PRIVATE_TARGETS=true`, which also governs webhook delivery. Note: HTTPS does not yet pin the connected address against a custom dispatcher, so a narrow DNS-rebinding window remains for HTTP monitors (tracked for a follow-up); the reported direct-target and redirect-to-internal vectors are closed

## [0.9.5] - 2026-05-26

### Fixed
- **Metadata filters were silently ignored on ClickHouse and MongoDB** (#226, issue #224): the metadata filter operators (`equals`, `not_equals`, `in`, `not_in`, `exists`, `not_exists`, `contains`) were only translated by the TimescaleDB query builder. The ClickHouse and MongoDB query translators never read `params.metadataFilters`, so any log search or alert rule that relied on a `metadata.*` filter came back unfiltered on those engines (the filter appeared to do nothing). ClickHouse now translates each filter to a predicate over the JSON `metadata` column using `JSONExtractString` paired with `JSONHas` to distinguish a missing key from an empty string (`not_in`/`not_equals` split on whether the key is present, `contains` uses `positionCaseInsensitive`). MongoDB builds one clause per filter keyed on `metadata.<key>`, all wrapped in `$and` so repeated filters on the same key don't overwrite each other, with `include_missing` controlling whether `not_equals`/`not_in` also match documents where the field is absent (`$exists`). Covered by new per-engine translator tests
- **Error notifications spammed one email per occurrence**: `processErrorNotification` sent an in-app notification, email and webhook for *every* exception occurrence, suppressed only when the error group's status was `ignored`. A high-frequency client error (e.g. a Svelte `effect_update_depth_exceeded` loop firing thousands of times) produced one exception row per occurrence and therefore thousands of identical alert emails. The job now throttles per error group: it atomically claims a notification slot via `UPDATE error_groups SET last_notified_at = now() WHERE status != 'ignored' AND (last_notified_at IS NULL OR last_notified_at <= cutoff) RETURNING id`, so only the first occurrence inside the cooldown window notifies and the rest are skipped. The conditional UPDATE is race-safe (concurrent jobs serialize on the row lock and re-evaluate the predicate against the freshly written timestamp), so even a burst of thousands collapses to a single notification per window. Cooldown is configurable via `ERROR_NOTIFICATION_COOLDOWN_MINUTES` (default 15, set `0` to notify on every occurrence). Occurrence counts on the error group and in-app dashboards are unaffected
- **`monitoring` rejected by the notification-channels defaults endpoint**: `PUT`/`GET /api/v1/notification-channels/defaults/:eventType` validated `:eventType` against a local Zod enum of `['alert', 'sigma', 'incident', 'error']` that was missing `monitoring`, even though the shared `NotificationEventType` type, the DB `organization_default_channels` constraint (migration 037) and the service all support it. Setting a default monitoring channel returned `400 Validation error` ("received 'monitoring'"). Added `monitoring` to the route enum so the five event types are consistent across the stack

### Added
- **Migration 043 `error_notification_throttle`**: adds a nullable `last_notified_at TIMESTAMPTZ` column to `error_groups`, used as the per-group notification cooldown anchor (see the error-notification throttle fix above)

### Security
- **Resolved 19 Dependabot advisories** (8 high, 11 moderate) by bumping direct dependencies and pinning patched versions through the root pnpm `overrides`. `protobufjs` → `7.6.1` (kept on the 7.x line via `>=7.5.8 <8`; covers code injection, prototype-pollution gadget, unbounded-recursion DoS, unsafe option paths, crafted-field DoS, overlong UTF-8 in `@protobufjs/utf8 >=1.1.1`). `kysely` → `0.28.17` (bounded `>=0.28.17 <0.29`; JSON-path traversal injection in `JSONPathBuilder.key()`/`.at()`). `svelte` → `5.55.9` (`>=5.55.7`; SSR XSS via spread attributes and promise serialization, DOM-clobbering XSS, `<svelte:element>` ReDoS). `@sveltejs/kit` → `2.61.1` (`>=2.60.1`; `query.batch` cross-talk). `fast-uri` → `3.1.2` (path traversal + host confusion via percent-encoded segments). `qs` → `6.15.2` (DoS in `qs.stringify`), `devalue` → `5.8.1` (sparse-array DoS), `brace-expansion` → `5.0.6` (numeric-range DoS), `ws` → `8.21.0` (uninitialized memory disclosure). `protobufjs` and `kysely` were deliberately held on their current major/minor lines (their "latest" is a breaking jump) while still landing on the patched release

## [0.9.4] - 2026-05-05

### Changed
- **`GET /api/v1/projects/data-availability` rewritten to read from cached flags on `projects`** instead of fanning out `N*3` existence queries to the reservoir per call. In production (ClickHouse, ~70M rows) the old path scanned `count(*)` and `LIMIT 1` probes across logs/traces/metrics for every project in the org, taking 6s+ on non-trivial orgs. The new path is a single `SELECT id, has_logs_at, has_traces_at, has_metrics_at FROM projects WHERE organization_id = $1` plus an in-memory staleness filter against `organizations.retention_days`, returning in <50ms regardless of ingest volume. The response shape is unchanged (`{ logs: string[], traces: string[], metrics: string[] }`)
- **Ingest paths mark data-availability flags fire-and-forget**: after a successful batch in logs / traces / metrics ingest, `projectsService.markHasData(projectId, kind)` updates `projects.has_X_at`. A module-scoped in-memory debounce (5 min per `(projectId, kind)`) prevents UPDATE spam on hot projects: at most one UPDATE per 5 min per pod per project per kind. Failures are logged and swallowed so ingest is never impacted; the boot-time backfill is the safety net

### Added
- **Migration 042 `project_data_availability`**: adds nullable `has_logs_at`, `has_traces_at`, `has_metrics_at` `TIMESTAMPTZ` columns to `projects`. No backfill in SQL (handled at runtime, see below)
- **One-shot backfill at server boot**: `runDataAvailabilityBackfill()` runs fire-and-forget after `app.listen`, guarded by a `data_availability.backfilled` row in `system_settings` so subsequent boots are a no-op. It selects every project with all three flags still NULL and, for each, runs three `LIMIT 1` probes (logs / traces / metrics) via the reservoir in parallel. Throttled in batches of 10 with a 50ms pause to avoid hammering ClickHouse/Timescale/Mongo at boot. On a deployment with 1000 projects this takes ~6s on ClickHouse or MongoDB, up to ~30s on TimescaleDB when most projects are empty (chunk scan confirming zero rows). Force a re-backfill by deleting the safety row
- **Multi-engine staleness rule**: a project is reported as "has data" only if `has_X_at >= now() - organizations.retention_days`. Handles the "data aged out by retention" case without needing a background worker. The same logic works identically on TimescaleDB, ClickHouse and MongoDB deployments because the flag lives in Postgres and the reservoir only backs the ingest and backfill paths

### Fixed
- **`activity_overview` dashboard panel showed empty `logs` / `log_errors` series on ClickHouse and MongoDB**: the fetcher in `panel-data-service.ts` gated both the logs and the spans queries behind `reservoir.getEngineType() === 'timescale'`, so on non-Timescale engines those branches were skipped entirely and the panel rendered with all four log/span counters flat at zero (only `detections` and `alerts`, which read from Postgres operational tables, kept working). The logs path now branches: TimescaleDB still uses the `logs_hourly_stats` / `logs_daily_stats` continuous aggregate with the raw `logs` fallback, while ClickHouse and MongoDB go through `reservoir.aggregate({ interval: '1h' | '1d' })` (same dual pattern already used by `baseline-calculator`). Bucket boundaries from `toStartOfHour` / `$dateTrunc` align with the panel's UTC `buildBucketTimes`, so the keys collide cleanly. `logs` sums `total` per bucket, `log_errors` sums `byLevel.error + byLevel.critical`. Spans / span_errors stay TimescaleDB-only because `IReservoir` has no `aggregateSpans()` primitive, matching the existing convention in `trace_latency` and `trace_volume`
- **Missing `<title>` on 14 dashboard pages**: every tab opened on `/dashboard`, `/dashboard/admin/{organizations,projects,users,settings}` (list and detail), `/dashboard/monitoring` (list and detail) and `/dashboard/projects/[id]/{alerts,overview,performance,settings}` showed the generic fallback "LogTide" from `app.html` because no `<svelte:head><title>...</title></svelte:head>` was set on the page. They now follow the existing `Title - LogTide` convention used by the rest of the app, with dynamic titles where the entity is already in scope: `{$activeDashboard.name}` for the custom dashboards root, `{org.name}` / `{project.name}` / `{user.name ?? user.email}` / `{monitor.name}` for the four `[id]` pages (each with a sensible fallback while the loader resolves). The two pure-redirect pages (`/dashboard/projects/[id]` and `/dashboard/settings`, which `goto` their default sub-route on mount) intentionally keep no title since the destination sets one immediately

### Security
- **Bump `uuid` to 14.0.0** (GHSA-w5hq-g745-h8pq, CVE-2026-41907, MODERATE): `v3`, `v5` and `v6` accepted a caller-provided `buf` + `offset` but did not validate bounds, so a small buffer or an out-of-range offset produced silent partial writes instead of throwing `RangeError` like `v1`/`v4`/`v7` do. uuid is pulled in transitively by `bullmq` and `ldapts` (production) and `bson`/`ioredis` (dev only); both production consumers resolve to their ESM entry points from our `"type": "module"` backend, so the major bump from `^11.1.0` is safe (uuid 12+ dropped CommonJS, but we never load the CJS path). Added `"uuid": ">=14.0.0"` to the root pnpm overrides; resolves to `14.0.0`. Engines requirement of Node 20+ is already satisfied by `engines.node: ">=20.0.0"`
- **Bump `fast-xml-parser` to 5.7.3** (GHSA-gh4j-gqv2-49f6, CVE-2026-41650, MODERATE): `XMLBuilder` did not escape the `-->` sequence in comment bodies or the `]]>` sequence in CDATA sections, so user-controlled data flowing into either could break out and inject sibling XML nodes (XSS in browser-rendered XML, SOAP injection, RSS/SVG payloads, etc.). The fix lands in 5.7.0; we use it transitively only via `@aws-sdk/xml-builder` pulled in by `@types/nodemailer` (dev), but bumping the override from `>=5.5.7` to `>=5.7.0` clears the lockfile advisory. Resolves to `5.7.3`

## [0.9.3] - 2026-04-18

### Added
- **Traces live tail (SSE)**: new `GET /api/v1/traces/stream` Server-Sent Events endpoint polls the traces table once a second and emits new `trace_id`s as they appear, filtered by `projectId`, `service` (CSV) and `error`. On the frontend the traces page now has a "Live tail" switch + rows-limit selector (50/100/200/500/1000, persisted in `localStorage`) in the filter bar; incoming traces are prepended and the list is capped at the chosen limit. The `tracesEventSource` is torn down on `onDestroy` and on every filter-key change
- **Traces row click-to-expand with inline span list**: clicking a trace row now toggles an inline panel below it that fetches `GET /api/v1/traces/:traceId/spans` once (cached per `trace_id` for the session) and shows a compact table with Service / Operation / Kind / Duration / Status for each span. The "View" action still opens the full trace detail page
- **Traces keyboard shortcuts**: `/` focuses the Trace ID input, `r` refreshes, `j`/`k` move the selection down/up with scroll-into-view, `enter` expands/collapses the selected trace. Registered via `shortcutsStore` under scope `traces` and unregistered on destroy
- **Traces export (JSON / CSV)**: new Export popover in the filter bar produces a client-side download of the current list (disabled during live tail or when the list is empty). CSV covers start_time / service / operation / duration_ms / span_count / error / trace_id
- **Monitoring entry in the command palette**: `cmd+k` now lists `Monitoring` under Navigation (icon + `g o` shortcut hint), matching the sidebar's Detect group so the page is reachable without leaving the keyboard
- **`trace_volume` dashboard panel**: new panel type that plots span count over time (optional errors line), configurable time range (`1h`/`6h`/`24h`/`7d`) and optional service filter. Mirrors the shape of the existing logs "Log Volume" panel but for OTLP traces. Reads the `spans_hourly_stats` / `spans_daily_stats` continuous aggregate first, falling back to the raw `spans` hypertable with `date_trunc` only when the cagg is empty for the window (covers the `end_offset=1h` refresh lag on freshly-ingested data). TimescaleDB-only
- **`activity_overview` dashboard panel**: unified multi-series timeline combining logs, log errors, spans, span errors, detection events and alert triggers on a common bucket grid (hourly for ≤24h, daily for 7d/30d). Each series is individually toggleable in the config form. Per-source queries run in parallel and prefer the `logs_*_stats`, `spans_*_stats`, `detection_events_*_stats` continuous aggregates for cost; if a cagg returns zero rows for the window the fetcher falls back to the raw hypertable (`logs`, `spans`, `detection_events`) for that source only, so the panel stays correct on freshly-ingested data without running a raw scan in the hot path. Alerts always come from `alert_history` + `alert_rules` (no cagg exists for it)

### Changed
- **Monitoring page reorganized into tabs**: what was a single 1000-line scroll with three unrelated sections (Monitors, Incidents, Maintenance) plus a status-page config block wedged at the top is now a `Tabs.Root` with four tabs — **Monitors**, **Incidents**, **Maintenance**, **Status page** — each with its own header, its own primary CTA, and its own empty state. The Monitors tab gains a summary card grid (Total / Up / Down / Paused, each card clickable to filter the list by that status), a search input that matches name / target / type, and a "Clear filters" shortcut. Every row now has a one-click Pause/Resume button (previously buried in the edit form). Status-page visibility, password, slug and embed-badge config moved into the Status page tab. No changes to underlying API calls or permissions
- **Admin dashboard sidebar collapses on mobile**: the 256px admin sidebar was previously always visible, taking up a huge chunk of the viewport on phones. It now hides below `lg:` and opens as a fixed drawer triggered by a hamburger in a new mobile-only sticky header that also shows the current section name (Dashboard / Users / Organizations / etc). The drawer has a backdrop, is dismissed on nav-click or backdrop-click, and locks body scroll while open. Desktop behaviour unchanged
- **Dashboard footer wraps properly on mobile**: was a single `justify-between` row that squeezed "LogTide / Alpha v0.9.2" against "© 2026 LogTide · Documentation · GitHub" on narrow screens. Now stacks the brand block over the links block below `sm:` (each block keeps its own horizontal flow with `flex-wrap gap-x-4 gap-y-1`), and "Documentation" shortens to "Docs" under `sm:` to fit on a single line. Container padding also drops from `px-6 py-4` to `px-4 py-3` on mobile
- **User settings promoted from a dialog to a full page** at `/dashboard/account`. The cramped scrollable `UserSettingsDialog` modal (profile + password + tutorial restart + danger zone stacked inside a 32rem-wide overlay) is now a proper route using a `max-w-3xl` container with each concern split into its own `rounded-lg border bg-card` section (Profile / Change password / Onboarding / Danger zone). The dropdown menu item still says "User Settings" but now navigates instead of opening an overlay. `UserSettingsDialog.svelte` is removed. The delete-account confirmation remains a nested `AlertDialog` since that one is genuinely destructive and modal-appropriate
- **Public status page polished for mobile and clarity**: outer container shrinks from `px-4 py-10` to `px-3 py-6` on phones (only `sm:` and up gets the roomy desktop padding). The 45-day uptime bars drop their `min-w-[6px]` floor to `4px` on mobile so the whole row fits comfortably on 320px viewports. The footer ("Last updated …" and "Powered by LogTide") grows from `text-[10px]` to `text-xs` with a taller top margin, and "LogTide" is now styled as `text-primary font-medium hover:underline` so the link affordance is obvious (previously only a hover recolor). Incident update timestamps/status labels also bumped from `text-[10px]` to `text-xs`. The monitor-type badge (HTTP/TCP/etc.) hides below `sm` to free up the row for the name + uptime%. The password input switches from a fixed `w-64` to `w-full max-w-xs` so it never overflows narrow phones
- **Monitoring forms moved into modal dialogs**: the previous inline create/edit monitor form, the "New incident" form, the "Post incident update" form and the "Schedule maintenance" form were expanding/collapsing sections that shifted the whole page layout when opened. They now open as centered `Dialog` modals with `max-h-[90vh] overflow-y-auto` so tall forms (monitor create) scroll independently of the page. The per-row "Post update" Dialog is a single instance driven by a `showUpdateForm` id + an `updatingIncident` derived lookup, replacing the one-per-row inline expand. Form state, validations and submit handlers are untouched
- **Traces filter UI reworked into the same two-row pill bar as the search page**: row 1 keeps Time Range (`TimeRangePicker` in a popover), the Live tail switch, the List/Map view toggle and the Export menu. Row 2 exposes every filter as its own always-visible pill — Project (single-select), Services (multi-select), Status (tri-state: all / errors / ok), Duration range (min/max ms inputs), Trace ID (direct-navigate to the trace detail page). Pills switch to the `secondary` variant when a non-default value is set; "Clear all" appears when any filter is active. Mobile popovers use `w-[Xpx] max-w-[90vw]` so they never overflow the viewport. `handleTimeRangeChange` syncs picker state back into `timeRangeType` / `customFromTime` / `customToTime` so the trigger label survives popover close/remount
- **Traces backend accepts multi-value `projectId` and `service`** (CSV on the query string) and two new `minDurationMs` / `maxDurationMs` bounds on `GET /api/v1/traces`. The cross-project access check loops over every project in the list. `tracesService.listTraces` widens its input types to `string | string[]` and forwards to `reservoir.queryTraces`, which already supported these filters
- **Search page paginator now uses the same ellipsis/windowed control as the traces page**: shows up to four numbered buttons plus sentinel `…` on each side when `totalPages > 7`. Falls back to the previous "Page N" label when the backend doesn't return a total (storage engines without `total` in the query response). "Previous" / "Next" labels hide on `<sm` screens so only the chevron shows on phones
- **Empty states wait for the first load to complete before rendering** on the search, traces, errors and security-incidents pages. Each page now tracks a `hasLoadedOnce` flag flipped in the `finally` branch of its loader; until the first fetch resolves (success or failure) the page shows its skeleton instead of the "No Logs Yet / Start sending logs from your applications" onboarding card. Prevents the flash where an org that already has data showed the onboarding CTA during the initial render between mount and the first query. When a fetch legitimately returns zero rows, the page also distinguishes "nothing matches these filters" (with a Clear-filters shortcut) from "project has no data at all" (the full onboarding)
- **Search page filter UI reworked into a two-row pill bar**: row 1 keeps Search + mode, a Time Range popover trigger, Live Tail and Export inline. Row 2 exposes every filter as its own always-visible pill (Projects, Services, Hostnames, Levels, Trace ID, Session ID, Metadata) — each pill displays the current value (e.g. "Service: api-gateway", "Levels: 2") and opens its own popover for editing. Pills switch to the `secondary` variant when a non-default value is set so active filters are visible at a glance. A "Clear all" link appears at the end of the row when any filter is active. Popover widths use `w-[min(Xpx,calc(100vw-1rem))]` so they never overflow the viewport on phones. No semantic change to the underlying filter behavior (state, query params, live-tail flow, metadata apply/clear) - purely a layout/affordance pass replacing the previous six-column "Filters" Card
- **Auto-created Default dashboard now uses the new `activity_overview` panel** instead of the logs-only `time_series` "Log Volume" chart. Existing organizations keep their current dashboard untouched; the swap only affects orgs that don't yet have a default (i.e. new signups or orgs where the default was deleted and re-seeded via `ensureDefaultExists`)
- **Opt-in async buffer for reservoir writes**: new `ReservoirBuffered` decorator sits between the ingestion API and the storage engine. When enabled via `RESERVOIR_BUFFER_ENABLED=true`, POST `/api/v1/ingest` returns as soon as records are accepted into a shard-partitioned queue; a flush consumer pool drains to storage asynchronously. Two transports ship in the box: an optimized in-memory queue with signal-based wakeup (single-instance, not crash-safe) and a Redis Streams transport with consumer groups, `XAUTOCLAIM`-based stale reclaim, atomic `MULTI/EXEC` nack, and a DLQ side stream (multi-instance, durable). Circuit breaker bypasses to sync ingestion when the buffer fills beyond a configurable pending threshold or after repeated flush failures in a rolling window. Off by default; see `docs/async-buffer/` for when to enable and the per-engine benchmark table
- **`IReservoir` shared interface**: public type that `Reservoir` and `ReservoirBuffered` both implement, so downstream code (backend monitoring, etc.) can type against `IReservoir` without caring which implementation is live
- **Prometheus-style buffer metrics**: `reservoir_buffer_enqueued_total`, `reservoir_buffer_bypass_total`, `reservoir_buffer_flush_success_total`, `reservoir_buffer_flush_failure_total`, `reservoir_buffer_flush_duration_ms` (histogram), `reservoir_buffer_dlq_total`, `reservoir_buffer_breaker_state` (0 closed / 1 open / 2 half-open). All labelled by record kind and shard where applicable
- **Warning at startup when buffer is enabled on non-Timescale engines**: benchmarks show the buffer regresses p95 under saturation on ClickHouse and MongoDB (the bottleneck is the flush side, which the buffer cannot hide). The backend now logs a clear warning with a link to the docs when `RESERVOIR_BUFFER_ENABLED=true` is set together with `STORAGE_ENGINE=clickhouse` or `STORAGE_ENGINE=mongodb`
- **k6 load-test script `load-tests/buffered-vs-sync.js`** (`pnpm --filter @logtide/backend load:buffered-vs-sync`): constant-arrival-rate 100 req/s for 3 min, batch size 10, reports p50/p95/p99 + error rate. The file lives in the gitignored `load-tests/` directory; only the npm script is checked in
- **Graceful shutdown now drains the reservoir buffer in parallel with Fastify `app.close()`**: previously serialized, so a slow `app.close()` (BullMQ workers, websocket connections) could exhaust the container stop timeout before `shutdownReservoir()` ran. The new order calls them via `Promise.all`, giving the buffer its full `RESERVOIR_BUFFER_GRACEFUL_SHUTDOWN_MS` window to drain regardless of how long `app.close()` takes
- **Redis client in the backend's buffer path is now explicitly `quit()`-ed on shutdown**: `RedisStreamTransport` documents that it does not own the client, so the backend owns the lifecycle. Without this, the Redis connection was torn down by the process exit instead of closing cleanly
- **Buffer start-up failure is fail-fast**: when `RESERVOIR_BUFFER_ENABLED=true` and the consumer pool cannot start (e.g. Redis down at boot), the backend logs a CRITICAL message and `process.exit(1)` instead of silently continuing with a non-flushing buffer
- **`RedisStreamTransport` hardening**: `XPENDING` now filters by consumer name in `claimStale`, so delivery-count mapping is accurate even on busy streams with claims from other consumers; `getStats.oldestPendingAgeMs` now tracks the oldest not-yet-delivered entry (via `XRANGE` with exclusive start past the PEL tail) to match the documented contract; `nack` uses `MULTI`/`EXEC` so the DLQ write and the original ACK either both land or neither does; `enqueueMany` inspects pipeline `exec()` results and throws on the first error instead of swallowing them; default consumer name changed from `consumer-${pid}` to `${hostname}-${pid}-${randomHex}` to avoid collisions between containers with the same PID
- **`FlushConsumer` isolates partial failures by kind**: the three ingest calls (`ingest`, `ingestSpans`, `ingestMetrics`) now run via `Promise.allSettled`; the breaker records success only when all three succeed; metrics reflect per-kind reality; DLQ only counts the failed kinds on retry exhaustion. An optional `FlushLogger` can be injected; default falls back to `console`
- **`FlushConsumerPool` relaxes drain check to `pendingRecords == 0`**: previously also required `inflightRecords == 0`, which never converged when another backend instance held claims on the same Redis consumer group. Consumer-task crashes are now surfaced via `logger.error` instead of being swallowed by `Promise.allSettled`. Drain poll bumped from 50 ms to 200 ms to reduce chatter
- **`InMemoryTransport` uses signal-based wakeup**: `dequeue` no longer polls every 50 ms; enqueues wake waiters directly via a per-shard resolver list, and `stop()` unblocks waiters promptly. `enqueueMany` now batches records into a single `Array.push(...entries)` per shard plus one wake, eliminating the N-await bottleneck that made the in-memory buffer slower than sync on fast TimescaleDB workloads (p95 dropped from 4224 ms to 24 ms in the 3-min 100 req/s test)
- **Reservoir exposes `getEngine()` on the concrete `Reservoir` class (not on `IReservoir`)**: replaces the `(inner as unknown as { engine }).engine` cast inside `ReservoirBuffered`'s constructor. Kept out of the public interface so backend consumers typed against `IReservoir` cannot reach the engine and bypass the decorator
- **`ReservoirBuffered.ingest/ingestSpans/ingestMetrics` return the correct `IngestResult` shape**: `{ ingested, failed, durationMs }` instead of the previous `{ inserted }` masked by `as unknown as` casts. `durationMs` measures the enqueue time, so the value reflects the real cost imposed on the caller

## [0.9.2] - 2026-04-16

### Added
- **Generic metadata filters in log search and alert rules**: the search page and alert rule dialogs now expose a "Metadata filters" section backed by a new `MetadataFilterBuilder` component. Supported operators: `equals`, `not_equals`, `in`, `not_in`, `exists`, `not_exists`, `contains`. Filters are applied server-side via a GIN-indexed JSONB query builder in reservoir; alert evaluation also runs the same matcher in-process so rules can fire only when a specific metadata field matches
- **Configurable metadata columns in log table view**: users can add arbitrary `metadata.*` keys as extra columns in the search results table via a "Columns" picker. The selected column set is persisted per project in localStorage so it survives page reloads
- **Create user from admin panel** (issue #198): admins can now provision new accounts directly from `Admin → User Management` via a "Create User" button, without having to temporarily re-enable public signup. Opens a dialog to set email, name, password and optional admin role. Backed by a new `POST /api/v1/admin/users` endpoint that bypasses the `auth.signup_enabled` gate and logs a `create_user` entry to the audit log
- **Set a custom dashboard as default from the UI**: the dashboard switcher now shows a clickable star next to each org-wide, non-personal dashboard; clicking it promotes that dashboard to be the org's default. Backed by a new `POST /api/v1/custom-dashboards/:id/set-default` endpoint that atomically unsets the previous default and sets the new one in a single transaction, respecting the existing partial unique index. Personal and project-scoped dashboards are rejected with a 400
- **Editable project slug from monitoring page**: the status-page settings card in `/dashboard/monitoring` now exposes a "Public URL slug" input that lets the user rename a project's slug, with inline validation against a shared format check (lowercase alphanumeric + hyphens, 2-50 chars), reserved-word list (`api`, `admin`, `dashboard`, `status`, `auth`, `login`, `signup`, `logout`, `_app`, `health`), and per-org uniqueness. Conflicts surface as 409 with a friendly inline error; race conditions are caught at the DB layer via the new composite unique index
- **Editable organization slug from settings**: `/dashboard/settings/general` slug field is no longer read-only; owners can rename the org slug with the same validation rules and global uniqueness, with a warning that any existing status-page links and embed badges will break

### Changed
- **Public status page URL is now scoped under the organization** (BREAKING): page and badge URLs changed from `/status/:projectSlug` to `/status/:orgSlug/:projectSlug`. Affects the public web page, `/api/v1/status/:orgSlug/:projectSlug/badge.svg`, and `/api/v1/status/:orgSlug/:projectSlug/badge.json`. No redirect from the old URLs. Anyone embedding the badge SVG/JSON or sharing a status-page link must update the URL to include the org slug. Migration `040` simultaneously moves project-slug uniqueness from global back to per-org, so two different organizations can now both have a project named `frontend` without auto-suffixing

### Fixed
- **Security dashboard crashed with "Cannot read properties of null (reading 'toLowerCase')"** (issue #200): root cause was two parallel `unnest(mitre_techniques)` / `unnest(mitre_tactics)` calls in the same SELECT list of `SiemDashboardService.getMitreHeatmap`. PostgreSQL evaluates sibling set-returning functions in lockstep and NULL-pads the shorter array, so any detection event whose tactic and technique arrays had different lengths produced heatmap rows with a null tactic, which then crashed `MitreHeatmap.abbreviateTactic` on the frontend. The heatmap query now unnests techniques only and resolves each one to its canonical tactic via the shared `MITRE_TECHNIQUES` map (with sub-technique to parent fallback), eliminating the malformed pairs at the source. Frontend `MitreHeatmap` also filters cells with null tactic/technique and `DetectionEventsList.getLogLevelClass` defensively handles a null `level` as belt-and-suspenders

### Security
- **Bump `fastify` to 5.8.5** (GHSA-247c-9743-5963, CVE-2026-33806, HIGH): body schema validation could be bypassed by prepending a single space to the `Content-Type` header. Parser and validator disagreed on how to trim the header, so the body was still parsed but the schema lookup returned no validator and validation was skipped entirely. Upgraded from `^5.8.3` to `^5.8.5`
- **Bump `@sveltejs/kit` to 2.57.1** (GHSA-2crg-3p73-43xp, CVE-2026-40073, HIGH): `BODY_SIZE_LIMIT` could be bypassed under certain conditions in `adapter-node`. Tightened the pnpm override from `>=2.53.3` to `>=2.57.1`
- **Bump `@sveltejs/kit` to 2.57.1** (GHSA-3f6h-2hrp-w5wx, CVE-2026-40074, MEDIUM): calling `redirect` inside the `handle` hook with a location containing characters invalid for an HTTP header threw an unhandled `TypeError`, enabling DoS if the location included unsanitized user input

## [0.9.1] - 2026-04-14

### Fixed
- **Identifier pattern update/delete failed with "Organization ID is required"** (issue #193): PUT and DELETE routes required `organizationId` as an explicit query param or API key context, but session-based auth never sets that field. Now falls back to the user's first organization, consistent with GET and POST
- **Project rename failed with "Expected string, received null"** (issue #195): `updateProjectSchema` used `z.string().optional()` which rejects `null`, but projects without a description send `null` from the DB. Changed to `z.string().nullable().optional()` and updated `UpdateProjectInput` accordingly
- **Pipeline create/preview/import returned generic "Validation error"** (issues #193, #194): POST routes expected `organizationId` in the request body but the frontend sends it as a query param. Routes now merge the query param into the body before Zod validation. Frontend error messages now surface the first validation detail instead of the generic label
- **Invitation accept race condition**: wrapping the membership check + insert in a transaction caused the `accepted_at` update to roll back when throwing "already a member". Split the early-exit path out of the transaction and added `23505` unique-constraint handling for true concurrent accepts
- **SSE live tail duplicate sends**: `latestLog` picked the oldest entry from a DESC-sorted array instead of the newest, causing every poll to re-fetch and re-send all logs since the oldest timestamp. Replaced with a defensive max-time computation
- **Sigma sync corrupted `alert_rule_id` FK**: fallback `alertRuleId || existing.id` wrote the sigma rule's own PK into the alert_rules FK column when no alert was auto-created. Now omits the column entirely unless a new alert rule was just created
- **Exception log viewer returned empty results for org-wide error groups**: `getLogsForErrorGroup` passed an empty string as `projectId` to reservoir when no project filter was set. Now groups log IDs by their exception's `project_id` and issues one `getByIds` call per project
- **ReDoS in HTTP monitor body assertion**: user-supplied regex pattern was compiled with only a 256-char length limit, no catastrophic-backtracking check. Added `safe-regex2` validation and a compile-error catch
- **OTLP int64 precision loss**: `parseInt()` silently truncated int64 attribute values exceeding `Number.MAX_SAFE_INTEGER`. Unsafe values are now kept as strings in metadata
- **PII salt race condition fallthrough**: if two workers raced on the first hash for an org, the loser could return an unpersisted local salt when the retry read failed, permanently desynchronizing PII hashes. Now scopes the catch to `23505` and throws on unexpected errors
- **Monitor status fallthrough on missing row**: `processCheckResult` silently skipped the entire state machine (no status update, no notifications) when `monitor_status` was undefined. Now re-reads from DB or creates a default row before proceeding
- **Test isolation: auth mode pollution across test files**: `system_settings` was never reset between tests, so any test setting `auth.mode='none'` caused 12 unrelated "401 without auth" assertions to return 503. Added cleanup + cache invalidation to global `beforeEach`
- **Sigma detection tests used `sigma_id` after code migrated to `id`**: fixture data still passed `rule.sigma_id` as `sigmaRuleId`, which would not match the new `.where('id', '=', ...)` queries
- **`translateDelete` dropped level filter in reservoir**: `pushFilter` return value was discarded for the `level` condition, corrupting `$N` parameter slots when both `service` and `level` filters were present
- **SQL injection in `querySpans` via `sortBy`/`sortOrder`**: user-controlled strings were interpolated directly into raw SQL in both TimescaleDB and ClickHouse engines. Added explicit column/direction allowlists
- **`ingestSpans` hardcoded `::uuid[]` for `project_id`**: ignored the `projectIdType` engine option, breaking text-based project IDs with a Postgres cast error
- **`localStorage` SSR crash in organization store**: 7 direct `localStorage` calls without a `browser` guard would throw `ReferenceError` during server-side rendering. Added `browser` check on all accesses
- **Invite token not URL-encoded in redirect**: `goto(/login?redirect=/invite/${token})` corrupted the redirect path for tokens containing `+`, `=`, or `/`. Now wraps in `encodeURIComponent`
- **`ruleId` not URL-encoded in security dashboard navigation**: inconsistent with `serviceName` and `technique` which already used `encodeURIComponent`
- **Missing UUID validation on monitoring route params**: all `/:id` handlers passed `request.params.id` directly to DB queries without format validation. Added Zod `.uuid()` parsing on every route
- **Negative `limit`/`days` in monitoring routes**: `Number("-1") || 50` evaluates to `-1` (truthy), passing a negative value to `LIMIT`. Replaced with a `parsePositiveInt` guard that clamps to `[1, max]`
- **Missing UUID validation on status-incident route params**: same issue as monitoring - `:id` params were used unvalidated in DB queries
- **SIEM comment body has no max length**: `z.string().min(1)` with no upper bound allowed arbitrarily large comment payloads. Added `.max(10000)`
- **Notifications and alerts `limit`/`offset` NaN passthrough**: `parseInt("abc")` returned `NaN`, which was passed to Kysely `.limit(NaN)`. Added safe integer parsing with fallback and max cap
- **Correlation `referenceTime` accepted invalid date strings**: schema validated only `{type: 'string'}`, so `new Date("garbage")` flowed into Kysely WHERE clauses as Invalid Date. Added `format: 'date-time'` and a defensive 400 response
- **Log pipeline comment contradicted jsonb merge direction**: code comment said "do NOT overwrite existing" but the in-progress fix had flipped the jsonb `||` operand order so pipeline fields now win. Updated comment to match actual behavior

## [0.9.0] - 2026-04-11

### Added
- **Service health monitoring and status pages** (issue #152): proactive uptime monitoring with auto-generated public status pages
  - **3 monitor types**: HTTP/HTTPS (configurable method, expected status, headers, body assertion), TCP ping, and heartbeat (alert when no ping received within grace window)
  - **HTTP config**: per-monitor `httpConfig` with method, expectedStatus, custom headers, and body assertion (contains or regex) - stored as JSONB, validated via Zod
  - **Per-monitor severity**: incident severity is configurable per monitor (`critical`, `high`, `medium`, `low`, `informational`) instead of hardcoded `high`
  - **BullMQ-style polling**: worker checks all due monitors every 30s, batched in groups of 20 concurrent checks via `Promise.allSettled`
  - **TimescaleDB storage**: `monitor_results` hypertable with 7-day compression, 30-day retention, and `monitor_uptime_daily` continuous aggregate refreshed hourly
  - **State machine**: consecutive failure tracking with configurable threshold, atomic incident dedup guard (`WHERE incident_id IS NULL`), auto-resolve on recovery
  - **Auto-incident creation**: when failure threshold is crossed, a SIEM incident is created with `source: 'monitor'` and linked via `monitor_id`; notifications sent via existing email/webhook channels
  - **Public status page** (`/status/:projectSlug`): Uptime Kuma-inspired design with 45-day heartbeat bar grid, per-monitor uptime badge, overall status banner, custom CSS tooltips, light/dark mode toggle
  - **Status page access control**: configurable visibility per project - disabled (default), public, password-protected, or org-members-only
  - **Scheduled maintenances**: create maintenance windows with start/end times; active maintenances suppress monitor incident creation and display a banner on the status page
  - **Manual status incidents**: create public incident communications (investigating → identified → monitoring → resolved) with update timeline, independent from SIEM incidents
  - **Heartbeat endpoint**: `POST /api/v1/monitors/:id/heartbeat` accepts both API key and session auth, rate-limited to 600/min
  - **Project slugs**: auto-generated from project name on creation, unique per org, backfilled for existing projects via migration
  - **Dashboard UI** (`/dashboard/monitoring`): monitor list with project selector, create/edit/delete forms with client-side validation, detail page with refresh button, uptime chart, recent checks, copy heartbeat URL
  - **Monitoring navigation**: added to sidebar under "Detect" section alongside Alerts and Security

### Fixed
- **Status page slug collision**: `getPublicStatus` now filters by `status_page_public` flag instead of returning the first project matching the slug, preventing cross-org data leaks
- **`createMonitor` not transactional**: monitor and `monitor_status` inserts are now wrapped in `db.transaction()` to prevent orphaned monitors
- **`mapMonitor` typed**: replaced `any` parameter with proper `MonitorWithStatusRow` interface for compile-time safety
- **Org membership check optimized**: monitoring routes now use a single `SELECT WHERE user_id AND organization_id` query instead of fetching all user orgs and scanning in JS
- **Redundant DB read eliminated**: `processCheckResult` now receives status data from the already-fetched monitor object instead of issuing a second SELECT
- **Target validation on update**: PUT endpoint now validates target format against monitor type (HTTP must start with `http://`/`https://`, TCP must contain `:`)
- **`$derived.by` fix**: monitor detail page uptime calculation now uses `$derived.by()` instead of `$derived(() => ...)` for correct Svelte 5 reactivity
- **`@const` placement**: replaced invalid `{@const}` inside `<div>` elements with `{#if}/{:else}` blocks for Svelte 5 compatibility
- **`uptimePct` type coercion**: Postgres `ROUND()` returns numeric as string - status page now coerces to number before calling `.toFixed()`
- **Default `failureThreshold` aligned**: frontend form default changed from 3 to 2 to match backend default
- **Test setup cleanup**: added `monitor_results`, `monitor_status`, `monitors`, `incident_alerts` to global `beforeEach` cleanup

- **Log parsing and enrichment pipelines**: define multi-step processing rules that automatically parse and enrich incoming log messages before they are stored
  - **5 built-in parsers**: nginx (combined log format), apache (identical to nginx), syslog (RFC 3164 and RFC 5424), logfmt, and JSON message body
  - **Custom grok patterns**: `%{PATTERN:field}` and `%{PATTERN:field:type}` syntax with 22 built-in patterns (IPV4, WORD, NOTSPACE, NUMBER, POSINT, DATA, GREEDYDATA, QUOTEDSTRING, METHOD, URIPATH, HTTPDATE, etc.) and optional type coercion (`:int`, `:float`)
  - **GeoIP enrichment**: extract country, city, coordinates, timezone, and ISP data from any IP field using the embedded MaxMind GeoLite2 database
  - **Async processing via BullMQ**: pipelines run as background jobs after ingestion - zero impact on ingestion latency
  - **Project-scoped vs org-wide**: pipelines can target a specific project or apply to all projects in the organization; project-specific pipelines take priority over org-wide ones
  - **Pipeline preview**: test any combination of steps against a sample log message and inspect per-step extracted fields and the final merged result before saving
  - **YAML import/export**: import pipeline definitions from YAML with `name`, `description`, `enabled`, and `steps` fields; upserts (replace existing pipeline for the same scope)
  - **In-memory cache**: `getForProject` caches the resolved pipeline per project for 5 minutes, automatically invalidated on create/update/delete
  - **Settings UI** (`/dashboard/settings/pipelines`): list, enable/disable toggle, create, edit, and delete pipelines with live org-switch reactivity (`$effect` instead of `onMount`)
  - **Step builder**: interactive UI for adding, reordering, and configuring parser, grok, and geoip steps with per-type configuration forms
  - **Pipeline edit page** redirects to the list when the active organization is switched, preventing stale-ID errors

- **Custom dashboards with configurable panels** (issue #151): user-built dashboards replace the previous fixed `/dashboard` page, with team-specific views across all observability domains
  - **9 panel types** covering every data source: time series, single stat, top-N table, live log stream, alert status (logs/alerts), metric chart and metric stat (OTLP metrics with avg/sum/min/max/count/last/p50/p95/p99 aggregations), trace latency (p50/p95/p99 from spans), detection events (SIEM by severity), monitor status (uptime + response time)
  - **Panel registry architecture**: adding a new panel type touches only 6 files (shared types, backend Zod schema, backend fetcher, frontend panel component, frontend config form, frontend registry entry); the renderer, container, store, and routes never need to change
  - **Drag-and-drop reorder** via `svelte-dnd-action` with optimistic local state and a single PUT save
  - **Drag-to-resize** with bottom-right pointer-event handle, snapping to grid units; constrained by per-type min width/height from the registry
  - **Responsive 12/6/1 column grid** that collapses panels to 6 columns on tablet (640-1024px) and 1 column on mobile (<640px); stored widths are always in the canonical 12-col reference and scale proportionally
  - **Auto-created Default dashboard** per organization, idempotent via Postgres unique-violation guard, replicating the previous fixed layout (4 stat cards + log volume + top services + top error messages) so existing users see no visual change
  - **Inline edit mode** with toggle, no separate edit page; pending changes are kept in a snapshot and discarded on Cancel
  - **Per-panel configuration dialogs** with type-specific forms (level toggles, intervals, aggregation pickers, percentile selectors)
  - **Dashboard switcher dropdown** in the page header with personal/shared distinction, create, delete (default protected), import, export
  - **YAML import/export**: dashboards round-trip through YAML for version-controlling alongside infrastructure code; import regenerates panel IDs and uses `JSON_SCHEMA` to block JS-tag prototype pollution
  - **Versioned JSON schema** (`schema_version: 1`) with a migration framework in `@logtide/shared`: each version writes a `MigrationFn` indexed by target version, `migrateDashboard` walks the chain on every read; clamps out-of-range versions defensively
  - **Cross-org isolation guard**: every panel data fetch verifies that `config.projectId` belongs to the requesting org, preventing data leaks via crafted YAML imports or stale references
  - **Batch panel data endpoint** (`POST /:id/panels/data`): single round-trip fetches all panel data via `Promise.allSettled`, individual panel errors do not fail the dashboard
  - **Organization scoping**: dashboards are org-scoped with optional `is_personal` flag (only visible to creator) and `created_by` tracking; partial unique indexes prevent multiple defaults per (org, project) scope
  - **Migration `039_custom_dashboards.sql`**: JSONB `panels` column with GIN index for future panel-type filtering, partial unique indexes for default scope guarantees

## [0.8.7] - 2026-04-06

### Fixed
- **Quick Start cURL example failed validation**: the empty-state code snippet sent `{logs: [{level, service, message}]}` without a `time` field, but `logSchema` required it for the standard ingestion path (only the array-format path ran `normalizeLogData`). The schema now defaults `time` to the current ISO string when missing, so copy-paste examples and minimal payloads validate without requiring users to inject a timestamp.
- **Noisy Sigma worker logs**: `[SigmaDetection] No matches found` was emitted at info level on every batch with no detections, flooding worker output in normal operation. The line is now gated behind `DEBUG_SIGMA=true` so it only appears when explicitly opted in.
- **No admin user when `INITIAL_ADMIN_*` not set** ([#188](https://github.com/logtide-dev/logtide/issues/188)): on a fresh instance without `INITIAL_ADMIN_EMAIL`/`INITIAL_ADMIN_PASSWORD`, no usable admin existed and admin settings were unreachable. The bootstrap no longer creates a system fallback user; instead, the first user to register (via `/register` or external auth provider) is automatically promoted to admin if no admin exists yet.

## [0.8.6] - 2026-03-31

### Fixed
- **ClickHouse traces/metrics data-availability always empty**: `queryTraces` and `queryMetrics` passed raw `0` for epoch dates as `DateTime64(3)` parameter, which ClickHouse can't parse; now uses the same `toDateTime64()` clamp used by log queries
- **Stale session after volume reset**: dashboard only checked `localStorage` for a token without validating it against the backend; now calls `/auth/me` on load and auto-logs out if the session is invalid

## [0.8.5] - 2026-03-28

### Security
- **Cross-org isolation fix in SIEM**: `linkDetectionEventsToIncident` now scopes detection events to the requesting organization, preventing cross-tenant data corruption via crafted API calls
- **Cross-org auth bypass in pattern routes**: PUT and DELETE handlers for correlation patterns now verify organization membership before mutating data (same check GET/POST already had)
- **SSRF protection for legacy webhook path**: the alert-notification job's direct `fetch()` call now validates URLs against private/internal IP ranges, matching the `WebhookProvider` safeguard
- **Disabled user login blocked**: `POST /login` now checks the `disabled` flag before creating a session, preventing disabled accounts from obtaining tokens
- **Expired invitation info leak**: `getInvitationByToken` now filters on `expires_at > NOW()`, preventing enumeration of expired invitation details

### Fixed
- **SIEM dashboard timeline crash**: `time_bucket()` call was missing `::interval` cast on the parameterized bucket width, causing a PostgreSQL type error that broke the timeline widget for all users
- **SSE real-time events broken**: SIEM store and incident detail page read auth token from `localStorage('session_token')` (wrong key), so the SSE connection never authenticated; now uses `getAuthToken()` from the shared auth utility
- **SSE log stream duplicate emission**: when multiple logs shared the same timestamp, the inclusive `from` bound caused them to be re-sent on every poll tick; stream now tracks sent log IDs to deduplicate
- **Incident severity auto-grouping wrong**: `MAX(severity)` used PostgreSQL alphabetical ordering (`medium` > `critical`), producing incorrect severity on auto-grouped incidents; now uses ordinal ranking
- **Sigma notification failures silent**: notification job payload was missing `organization_id` and `project_id`, and `markAsNotified` was called with `null` historyId; both now handled correctly
- **Incidents pagination total always zero**: `loadIncidents` in the SIEM store never wrote `response.total` to `incidentsTotal`
- **Memory leaks on navigation**: 20+ Svelte components called `authStore.subscribe()` without cleanup; all now store the unsubscribe function and call it in `onDestroy`
- **`offset=0` silently dropped**: API client functions used `if (filters.offset)` which is falsy for zero, so page-1 requests never sent the `offset` parameter; changed to `if (filters.offset != null)`
- **Search debounce timer leak**: `searchDebounceTimer` was not cleared in `onDestroy`, causing post-unmount API calls when navigating away mid-search
- **`verifyProjectAccess` double call**: when `projectId` is an array, the first element was verified twice (once before the loop, once inside it); consolidated into a single loop
- **`updateIncident` silent field skip**: `title`, `severity`, and `status` used truthy checks (`&&`) instead of `!== undefined`, inconsistent with `description` and `assigneeId`
- **Webhook error messages empty**: `response.statusText` is empty for HTTP/2; error now reads the response body for useful detail
- **Retention job crash on empty orgs**: `Math.max(...[])` returns `-Infinity`, cascading to an `Invalid Date` in the `drop_chunks` call; early return added when no organizations exist
- **`escapeHtml` DOM leak**: PDF export's `escapeHtml` created orphaned DOM nodes in the parent document; replaced with pure string replacement
- **Webhook headers validation missing**: `CreateChannelDialog` silently swallowed invalid JSON in the custom headers field; now validates on submit
- **`getIncidentDetections` no org scope**: query now accepts optional `organizationId` for defense-in-depth filtering
- **Stale shared package types**: dist contained outdated `Project` and `Incident` interfaces with phantom fields (`slug`, `statusPageVisibility`, `source`, `monitorId`); rebuilt from source

### Changed
- **Docker config sync**: `docker-compose.build.yml` now matches `docker-compose.yml` with all environment variables (MongoDB, `TRUST_PROXY`, `FRONTEND_URL`, `INTERNAL_DSN`, `DOCKER_CONTAINER`), MongoDB service, and `fluent-bit-metrics` service
- **`NODE_ENV` for backend**: production `docker-compose.yml` now sets `NODE_ENV: production` on the backend service (worker and frontend already had it)
- **`docker/.env.example`**: added `STORAGE_ENGINE`, ClickHouse, and MongoDB configuration sections

### Dependencies
- `picomatch` 4.0.3 → 4.0.4 (fix ReDoS via extglob quantifiers + POSIX character class method injection)
- `brace-expansion` 5.0.2 → 5.0.5 (fix zero-step sequence DoS)
- `fast-xml-parser` 5.5.6 → 5.5.9 (fix entity expansion limits bypass)
- `fastify` bumped via dependabot
- `kysely` bumped via dependabot

## [0.8.4] - 2026-03-19

### Added
- **Skeleton loaders and loading overlays**: all dashboard pages now show content-shaped loading states instead of blank spinners
  - New `Skeleton`, `SkeletonTable`, and `TableLoadingOverlay` components (`src/lib/components/ui/skeleton/`)
  - Directional shimmer animation via `@keyframes shimmer` using design tokens - works in light and dark mode, disabled for `prefers-reduced-motion`
  - **Initial load** (no data yet): animated skeleton rows mirroring the page layout - stat cards on `/dashboard`, project cards on `/dashboard/projects`, table rows on search, traces, errors, admin tables, incidents, alerts history, and members
  - **Re-fetch** (filter change, pagination): existing content dims with a translucent overlay and centered spinner, preventing layout shift and context loss
  - Pages updated: `/dashboard`, `/dashboard/search`, `/dashboard/projects`, `/dashboard/alerts`, `/dashboard/errors`, `/dashboard/traces`, `/dashboard/security`, `/dashboard/security/incidents`, `/dashboard/admin/organizations`, `/dashboard/admin/users`, `/dashboard/admin/projects`, `/dashboard/settings/members`
  - Automated Helm chart releases: every stable Docker image release now triggers a `repository_dispatch` to `logtide-dev/logtide-helm-chart`, which auto-bumps `appVersion` and chart `version` (patch), commits, and publishes a new chart release to the Helm repo on GitHub Pages

### Fixed
- API 400 responses now include a `details` array with field-level validation errors instead of just a generic message. Covers both Fastify/AJV schema validation and Zod validation errors (including uncaught `ZodError` that previously returned 500)
- Admin pages returned 502 Bad Gateway on direct load/reload: the admin layout (`+layout@.svelte`) breaks out of the dashboard layout chain, so `ssr = false` was not inherited; added a dedicated `+layout.ts` to the admin section
- `/dashboard/admin/projects/[id]` crashed with "Something went wrong" due to `formatDate` being called but not defined (function was named `formatTimestamp`)
- `POST /api/v1/logs/identifiers/batch` slow: the route was calling `reservoir.getByIds` (hitting ClickHouse/TimescaleDB/MongoDB) only to verify project access, then querying `log_identifiers` (PostgreSQL) separately. Since `log_identifiers` already stores `log_id → project_id` + identifier data, the storage engine call is now bypassed entirely - one PostgreSQL query replaces the N×storage-engine-roundtrips loop. Added bloom filter skip index on `id` in ClickHouse and a standalone `id` index in TimescaleDB (migration 032) for `getByIds` used by `findCorrelatedLogs`
- `GET /api/v1/logs/hostnames` taking 8+ seconds: the 6h window cap was only applied when `from` was absent - explicit `from` params (e.g. 24h range from the search page) bypassed it and triggered a full-range metadata scan; cap now clamps any window to 6h max. Added `limit: 500` to the distinct call. Per-engine optimizations: **ClickHouse** adds a `hostname` materialized column (computed at ingest, eliminates `JSONExtractString` at query time) and uses it directly in distinct queries; **TimescaleDB** adds a composite expression index `(project_id, (metadata->>'hostname'), time)` (migration 032); **MongoDB** adds a sparse compound index on `metadata.hostname`. All three engines also now extract the metadata field in a subquery (once per row vs 3×)

## [0.8.3] - 2026-03-18

### Added
- **Comprehensive Audit Logging**: major expansion of the audit trail system to cover all critical platform actions for improved compliance (GDPR/SOC2) and security monitoring.
  - **Log Access Auditing**: every log search, trace view, context lookup, single log detail view, and live stream connection is now recorded with user identity, IP address, and query parameters.
  - **External Authentication Auditing**: successful logins via OIDC and LDAP providers are now tracked, including new user registration events.
  - **Identity Management Auditing**: linking and unlinking of external identities (Google, GitHub, LDAP, etc.) to user accounts is now recorded.
  - **Authentication Provider Auditing**: all administrative actions on auth providers (create, update, delete, reorder) are now fully audited with configuration change summaries.
  - **System Settings Auditing**: any changes to global platform settings (auth mode, signup status, default users) are now tracked with before/after metadata.
  - **Session Auditing**: viewing of active session lists and individual session event timelines is now recorded.
  - Audit metadata now includes detailed context like search queries (`q`), filter parameters, and updated keys for configuration changes.
- OIDC login page now shows brand icons for well-known providers (Google, Microsoft/Azure, GitHub, GitLab, Okta, Auth0, Keycloak, Authentik); unknown providers fall back to the generic icon
- Backend auto-detects the provider icon from the issuer URL when creating or updating an OIDC provider, with name/slug matching as fallback for self-hosted setups

### Fixed
- Date and number formatting localization: removed hardcoded locales (`it-IT`, `en-US`) from the frontend (SIEM, Search, Admin, etc.) to ensure the application automatically respects the user's browser/system language settings.
- `GET /api/v1/projects/data-availability` returned `logs: []` (and incorrect traces/metrics) when `STORAGE_ENGINE=clickhouse` or `mongodb`; the endpoint now routes all three checks through the reservoir so they hit the correct backend

## [0.8.2] - 2026-03-16

### Fixed
- Admin pagination: `limit` is now capped at 200, preventing oversized result set allocation
- NDJSON ingestion: lines exceeding 1MB are now rejected with HTTP 400
- Log metadata: `api_key_id` no longer stored in log metadata (information disclosure)

### Added
- SigmaHQ rules now auto-sync daily at 2:30 AM for organizations with existing community rules
- Log detail panel: "View Trace →" link navigates directly to the trace timeline when a `trace_id` is present
- Audit log entries for alert rule create, update, and delete operations

## [0.8.1] - 2026-03-15

### Added

- **Project visibility in Exceptions**: The `/dashboard/errors` list and the individual error group detail pages now explicitly display the name of the project that generated the error.
- **API Key visibility in Exception logs**: The recent logs tab within an error group detail page now displays the specific API Key name used to ingest the log. Ingestion now injects the `api_key_id` into log metadata.

### Fixed

- **Project data-availability ignoring storage engine**: `GET /api/v1/projects/data-availability` was always querying the PostgreSQL `logs` table via Kysely, returning `logs: []` when `STORAGE_ENGINE` was set to `clickhouse` or `mongodb`. The logs check now uses `reservoir.distinct()` which routes to the correct storage backend.
- **Search page showing no projects when `logs` is empty array**: the project filter guard `logsProjectIds ?` was truthy for `[]`, filtering out all projects. Changed to `logsProjectIds?.length` so an empty array correctly falls back to showing all projects.

## [0.8.0] - 2026-03-14

### Added

- **Browser & Frontend SDK Enhancements** (#156): Sentry-level browser observability across all frontend framework SDKs
  - **`@logtide/browser` package**: new dedicated browser SDK with session tracking, Web Vitals, rich breadcrumbs, and offline resilience
  - **Session context**: per-tab `session_id` via `sessionStorage` + in-memory cache, wired through full stack (SDK → backend column → reservoir → UI filter)
  - **Core Web Vitals**: automatic LCP, INP, CLS collection via `web-vitals` library with configurable sampling rate
  - **Click breadcrumbs**: event-delegation-based click/input tracking with `data-testid` capture, debounced inputs, never captures values
  - **Network breadcrumbs**: monkey-patched `fetch` + `XMLHttpRequest` recording method/URL/status/duration, query param stripping by default, configurable deny list
  - **Offline resilience**: `OfflineTransport` wrapper that buffers logs/spans during connectivity loss (bounded queue), flushes on reconnect, `sendBeacon` on page unload
  - **Source maps**: `@logtide/cli` with `logtide sourcemaps upload` command, backend storage/un-minification service, original file/line/column/function in stack frames, frontend toggle between minified and original frames
  - **Framework improvements**:
    - Next.js: RSC error detection (`mechanism: 'react.server-component'`), route params from `__NEXT_DATA__` in navigation breadcrumbs
    - Nuxt: `logtidePiniaPlugin` for Pinia action breadcrumbs
    - SvelteKit: route context in `handleError`, `createBoundaryHandler()` for `<svelte:boundary>`
    - Angular: NgZone context detection (`angular.zone: 'inside'/'outside'`) in error handler
  - **Project-scoped dashboard**: Overview tab for all projects, auto-detected Performance and Sessions tabs for browser SDK projects
  - **Capabilities API**: `GET /api/v1/projects/:id/capabilities` auto-detects `hasWebVitals` and `hasSessions` from recent data
  - Backend: migrations 029-031, `session_id` column on logs, `sourcemaps` table, `original_*` columns on `stack_frames`
  - SDK: 212 tests across 8 packages (browser: 41, core: 111, nextjs: 17, nuxt: 7, sveltekit: 20, angular: 7, cli: 9)

- **Metrics Dashboard & Rollups** (#150): first-class metrics experience with pre-aggregated rollups and multi-panel dashboard
  - Redesigned metrics page with **Overview** and **Explorer** tabs
  - Overview panel: service-grouped metric cards with sparkline charts (ECharts), latest/avg/min/max values
  - Pre-aggregated rollups for fast dashboard queries:
    - TimescaleDB: `metrics_hourly_stats` and `metrics_daily_stats` continuous aggregates with refresh policies
    - ClickHouse: `metrics_hourly_rollup` and `metrics_daily_rollup` materialized views
    - MongoDB: on-the-fly aggregation pipeline (no materialized views needed)
  - Smart rollup routing: auto-detects eligible queries (1h/1d interval, compatible aggregation) and falls back to raw table
  - `GET /api/v1/metrics/overview` endpoint with `serviceName` filter
  - `serviceName` filter added to `/aggregate` endpoint
  - Cross-signal correlation: click chart data point → navigate to traces with time window
  - Project selector in metrics header for quick switching
  - `ServiceSelector` component with service dropdown and segmented time range buttons
  - `MetricCard` component with type badge and ECharts sparkline
  - `OverviewPanel` component with per-service metric groups and cross-links to traces/logs
  - Frontend API client and store extended with overview support
  - 13 new reservoir tests (rollups + overview) across TimescaleDB and ClickHouse engines

- **Smart Project Selectors**: project dropdowns now only show projects that have data in the relevant category
  - `GET /api/v1/projects/data-availability` endpoint returns per-category project IDs (logs, traces, metrics)
  - Metrics page filters to projects with metrics data
  - Traces page filters to projects with traces data
  - Search page filters to projects with logs data
  - Graceful fallback to all projects if availability check fails

- **MongoDB Storage Adapter** (#157): full MongoDB backend for the `@logtide/reservoir` storage abstraction layer
  - All 33 `StorageEngine` methods implemented (logs, spans, traces, metrics, exemplars)
  - `MongoDBQueryTranslator` extending abstract `QueryTranslator` for filter/query translation
  - `EngineType` union extended: `'timescale' | 'clickhouse' | 'mongodb'`
  - Factory support with `createStorageEngine('mongodb', config)` and client injection
  - Sub-path export `@logtide/reservoir/mongodb`
  - Docker Compose profile-gated MongoDB 7.0 service
  - Backend `getMongoDBConfig()` with URI parsing and `authSource` support
  - MongoDB health check in admin service
  - Frontend admin dashboard updated for 3-engine support (TimescaleDB/ClickHouse/MongoDB)
  - 34 unit tests + 66 integration tests (100 total)

- **Golden Signals with Percentiles** (#163): P50/P95/P99 percentile aggregation across all storage engines
  - New `percentile` aggregation function for TimescaleDB, ClickHouse, and MongoDB engines
  - Golden Signals panel with dedicated charts (request rate, error rate, latency percentiles)
  - Metrics E2E tests

- **Reservoir Benchmark Suite**: comparative benchmarking framework for storage engines
  - k6-based benchmark scripts for ingestion and query workloads
  - Support for TimescaleDB, ClickHouse, and MongoDB engines
  - Seeding scripts with configurable batch sizes (up to 100k)

- **Custom Time Range Picker**: custom time range support in TimeRangePicker synced with URL parameters

- **DSN Copy in API Key Dialog**: copy the DSN connection string (`https://KEY@host`) directly when creating an API key, for quick SDK setup

- **Error Boundaries**: layout-level error boundaries for improved error handling and recovery

### Security

- Validate redirect URLs and sanitize release paths to prevent open redirect attacks
- Bump fastify (security patch)

### Optimized

- **Batch ingestion**: `insertMany({ordered: false})` for maximum write throughput
- **Connection pool**: tuned `maxPoolSize: 100`, `minPoolSize: 5`, `maxIdleTimeMS: 60s`
- **Index strategy**: compound indexes matching query patterns, sparse indexes for nullable fields
- **Atomic trace upsert**: single `bulkWrite` with `$min/$max/$inc/$setOnInsert` (1 network round trip)
- **Auto-detect MongoDB 5.0+ features**: `$dateTrunc` for time bucketing, time-series collections
- **Client-side join** for service dependencies (O(n) Map vs O(n²) `$lookup`)
- **Parallel metric + exemplar ingestion**: `Promise.all` for independent collection inserts
- **Smart search**: `$text` index for clean terms, regex fallback for special characters
- **Cursor-based keyset pagination**: `time,id` tuples for consistent pagination
- **`limit+1` pattern**: detect `hasMore` without extra count query
- **Single-element `$in` avoidance**: exact match for single values, `$in` only for arrays
- **ClickHouse projections** for faster query execution, reduced `max_threads` to 2
- **Parallelized trace upserts** in span seeding (500 concurrent)
- **Optimized ClickHouse and MongoDB engine settings** for production workloads

### Fixed

- **Internal Logging Plugin**: fixed bug where `INTERNAL_DSN` was not passed to the `@logtide/fastify` plugin, preventing self-monitoring logs.
- **Backend Self-Monitoring**:
  - Improved DSN construction to automatically use `http://backend:8080` when running in Docker.
  - Added verbose logging at startup to show the connection status for internal logging.
  - Reduced batching and flush intervals for near real-time self-monitoring.
- **Docker Compose Configuration**:
  - Added missing `LOGTIDE_DSN` and `PUBLIC_LOGTIDE_DSN` to the frontend service.
  - Added `INTERNAL_DSN`, `FRONTEND_URL`, and `DOCKER_CONTAINER=true` to backend and worker services.
  - Corrected `worker` service configuration (moved environment variables from healthcheck block and fixed `SERVICE_NAME`).
- **Protocol Mismatch**: clarified requirement for `http` protocol in DSN when targeting local instances without SSL.
- Admin chart missing metrics and live tail search filtering

### Optimized

- **Project Capabilities Detection**: reduced scanning range from 7 days to 24 hours and optimized queries for Web Vitals and Sessions, making the initial dashboard load instant.
- **Dashboard Performance**: implemented a multi-engine intelligent optimization strategy that makes project dashboards instant even with millions of logs.
- **TimescaleDB Skip-Scan**: implemented Recursive CTEs for `distinct` queries, reducing execution time from minutes to milliseconds on high-cardinality fields like `service`.
- **Intelligent Volume Estimation**: all engines now support `countEstimate`, allowing the dashboard to bypass heavy operations on high-volume projects.
- **MongoDB Protection**: added safe timeouts and fallback logic for count operations on massive collections.
- Golden signals: pass serviceName + attributes filter, parallelize fetches
- ClickHouse `getMetricsOverview` alias collision
- Sessions query using proper parameterized SQL
- Timeline events project scoping and derived pattern
- Web vitals widget missing projectId
- Fluent Bit: `body_key` requires `headers_key` in HTTP output
- Fluent Bit metrics config comment parsing error
- Hardcoded API URL in API key dialog curl example now uses detected host

## [0.7.0] - 2026-02-26

### Added

- **OTLP Metrics Ingestion** (#4): complete OpenTelemetry metrics support, closing the observability stack (logs + traces + metrics)
  - `POST /v1/otlp/metrics` endpoint with protobuf and JSON support (gzip compression on both)
  - All 5 OTLP metric types: gauge, sum, histogram, exponential histogram, summary
  - Exemplar support with trace/span correlation (click metric → see related traces)
  - `metrics` + `metric_exemplars` TimescaleDB hypertables with compression (7d) and retention (90d)
  - Full ClickHouse support via reservoir abstraction
  - Query API: `GET /api/v1/metrics/names`, `/labels/keys`, `/labels/values`, `/data`, `/aggregate`
  - 7 aggregation intervals (1m–1w) and 6 aggregation functions (avg, sum, min, max, count, last)
  - Group-by label support for multi-series visualization
  - Svelte store + API client ready for frontend integration
  - 118+ tests covering ingestion, transformation, query, and both storage engines

- **Service Dependency Graph & Correlation Analysis** (#40): dedicated service map visualizing microservice interactions
  - Force-directed graph (ECharts) built from span parent-child relationships + log co-occurrence analysis
  - Enriched backend endpoint `GET /api/v1/traces/service-map` runs 3 parallel queries: span deps (reservoir), per-service health stats (continuous aggregates), log co-occurrence (trace_id self-join)
  - Health color-coding on nodes: green (<1% errors), amber (1-10%), red (>10%)
  - Click-to-inspect side panel showing error rate, avg/p95 latency, total calls, upstream/downstream edges
  - Dashed edges for log correlation, solid for span-based dependencies
  - PNG export, time range filtering, project picker

- **Audit Log**: comprehensive audit trail tracking all user actions across the platform for compliance and security (SOC 2, ISO 27001, HIPAA)
  - Tracks 4 event categories: log access, config changes, user management, data modifications
  - Logged actions: login, logout, register, create/update/delete organizations, create/update/delete projects, create/revoke API keys, member role changes, member removal, leave organization, admin operations
  - TimescaleDB hypertable with 7-day chunks, automatic compression (30 days), and retention policy (365 days)
  - High-performance in-memory buffer with periodic flush (50 entries or 1s interval) for non-blocking writes
  - Accessible to organization owners and admins via Organization Settings
  - Expandable table rows showing full event details: metadata, resource IDs, user agent, IP address
  - Category and action filters
  - CSV export with current filters applied (up to 10k rows)
  - Export actions are themselves audit-logged (meta-meta logging)

### Changed

- **Batch ingestion endpoint**: `POST /api/v1/ingest` now accepts flexible payload formats for better collector compatibility (Vector, Fluent Bit, etc.)
  - Standard format: `{"logs": [{...}]}` (unchanged)
  - Direct array: `[{log1}, {log2}]` (Vector with `codec: json`)
  - Wrapped array: `[{"logs": [{...}]}, ...]` (Vector with VRL wrapping)
  - Array formats auto-normalize fields via `normalizeLogData` (auto-generates `time`, normalizes `level`, extracts `service`)

- **UX Restructuring**: major navigation and page layout overhaul for better discoverability
  - **Sidebar grouped into sections**: Observe (Logs, Traces, Metrics, Errors), Detect (Alerts, Security), Manage (Projects, Settings) - replaces flat 11-item list
  - **Service Map merged into Traces**: list/map view toggle on the Traces page instead of a separate route
  - **Sigma Rules moved to Security**: Security page now has sub-nav with Dashboard, Rules, Incidents tabs - Alerts page simplified to just Alert Rules and History
  - **Project pages simplified**: removed duplicate log viewer (937 LOC deleted), added "View Logs" button that navigates to global search with project pre-filtered
  - **Settings restructured**: sub-navigation with General, Security & Data, Notifications, Team, Administration sections
  - **Command palette updated**: all 9 main pages accessible with keyboard shortcuts (`g d`, `g s`, `g t`, `g m`, etc.)

### Fixed

- **Admin Dashboard Missing Metrics**: Platform Activity chart now includes a Metrics series alongside Logs, Detections, and Spans, querying `metrics_hourly_stats` continuous aggregate for OTLP metric data points
- **Live Tail Search Filtering**: incoming logs via WebSocket are now filtered client-side against the active search query, trace ID, and session ID filters - previously live tail showed all incoming logs regardless of search criteria
- **OTLP Traces Ingestion**: fixed a critical typo in trace transformation where `resource_logs` was used instead of `resource_spans`, preventing proper parsing of OTLP/JSON traces.
- **OTLP Authentication**: fixed `authPlugin` to correctly handle `/v1/otlp` routes, allowing API Key authentication without requiring a valid user session.
- **LogTide JavaScript SDKs**: updated `@logtide/core`, `@logtide/fastify`, and `@logtide/sveltekit` to version `0.6.1` for improved OTLP compatibility and TraceID/SpanID serialization.
- **Frontend Environment Loading**: fixed DSN loading in SvelteKit by using `$env/dynamic/public` and added Vite proxy for `/v1/otlp` to avoid CORS issues in development.
- **LogTide SDK patterns update**: Updated all code examples in the dashboard, empty states, and onboarding flow to use the latest patterns from the `logtide-javascript` and `logtide-sdk-python` repositories.
  - Node.js examples now use `@logtide/core` with `hub.init()` and `hub.captureLog()` pattern.
  - Python examples now use the `logtide` package with `LogTideClient` and `client.info()` / `client.error()` methods.
  - Added correct Go OpenTelemetry examples in the Traces empty state.
- **Frontend warning cleanup**: eliminated all 46 TypeScript and Svelte compiler warnings across the codebase (26 unused imports/variables, 4 deprecated `<svelte:component>` usages, 7 a11y label warnings, 2 non-reactive bindings, and miscellaneous Svelte 5 migration issues)
- **Pagination total count**: search and incidents pages now show total count ("Showing 1 to 25 of ~1,234 logs") instead of incrementing per-page - logs use fast approximate count via EXPLAIN planner estimates (no full table scan), incidents use exact COUNT(*); stale cache entries with missing totals are automatically invalidated
- **Admin dashboard timeline gaps (ClickHouse)**: periodic drops to zero in Platform Activity chart caused by bucket key format mismatch - ClickHouse produced ISO timestamps (`2026-02-26T13:00:00.000Z`) while PostgreSQL produced text format (`2026-02-26 13:00:00+00`), preventing merge; now all bucket keys are normalized to ISO format and all 24 hourly buckets are pre-filled to eliminate gaps
- **Chart locale**: timestamps no longer hardcoded to Italian locale - charts now respect user's system language
- **Silent API errors**: search and traces pages now show error toasts when data loading fails
- **Empty states**: added "No services yet" and "No errors yet" empty states to dashboard widgets
- **Docker initialization**: database is now auto-created if it doesn't exist during startup

### Removed

- Dead code cleanup: unused `Navigation.svelte` component, duplicate log viewer in project pages, unreachable code paths

---

## [0.6.4] - 2026-02-26

### Changed

- **Batch ingestion endpoint**: `POST /api/v1/ingest` now accepts flexible payload formats for better collector compatibility (Vector, Fluent Bit, etc.)
  - Standard format: `{"logs": [{...}]}` (unchanged)
  - Direct array: `[{log1}, {log2}]` (Vector with `codec: json`)
  - Wrapped array: `[{"logs": [{...}]}, ...]` (Vector with VRL wrapping)
  - Array formats auto-normalize fields via `normalizeLogData` (auto-generates `time`, normalizes `level`, extracts `service`)

---

## [0.6.3] - 2026-02-22

### Fixed

- **Unauthenticated SMTP support**: SMTP email notifications no longer require `SMTP_USER` and `SMTP_PASS` - unauthenticated SMTP servers (e.g. port 25) now work correctly by only setting `SMTP_HOST`
  - `isSmtpConfigured()` now only checks for `SMTP_HOST`
  - All email transporters (alerts, incidents, errors, invitations, notification channels) conditionally include `auth` only when credentials are provided
  - `from` address now always uses `SMTP_FROM` instead of falling back to `SMTP_USER`
  - Updated `.env.example` docs to clarify that `SMTP_USER` and `SMTP_PASS` are optional

---

## [0.6.2] - 2026-02-20

### Added

- **Write-Only API Keys**: API keys now have a `type` field (`write` or `full`) to support client-side usage safely
  - `write` keys can only ingest logs - safe to expose in browsers, mobile apps, and frontend code
  - `full` keys can ingest and query - intended for server-side use only
  - New keys default to `write` type
  - Existing keys migrated to `write` type (breaking change - use `full` type for keys that need read access)
  - Key type displayed as badge in project settings API keys table
  - Key type selector in Create API Key dialog

- **Domain/IP Allowlist for API Keys**: Optional restriction on which origins or IPs can use an API key
  - Configure allowed domains, wildcard subdomains (`*.example.com`), or IP addresses per key
  - Browser requests validated against `Origin` header hostname
  - Server requests validated against request IP
  - Empty allowlist means no restrictions (default)
  - Up to 50 allowed origins per key

### Changed

- **Dogfooding SDK Migration**: Replaced `@logtide/sdk-node` with the official framework SDKs for self-monitoring
  - **Backend**: Now uses `@logtide/fastify` plugin for automatic HTTP request/response/error logging, per-request scoping, and W3C Trace Context propagation
  - **Worker**: Now uses `hub` from `@logtide/core` directly (`hub.captureLog()` / `hub.captureError()`) for job event logging
  - **Frontend (new)**: Added `@logtide/sveltekit` for both server-side and client-side self-monitoring
    - `hooks.server.ts`: `logtideHandle()` for SSR request tracing, `logtideHandleError()` for server errors, `logtideHandleFetch()` for distributed trace propagation on outgoing fetches
    - `hooks.client.ts`: `initLogtide()` for client-side hub initialization, `logtideHandleError()` for browser error capture
  - DSN configuration: `INTERNAL_DSN` env var takes priority, falls back to constructed DSN from `INTERNAL_API_KEY` + `INTERNAL_LOGGING_API_URL` via bootstrap
  - Frontend DSN: `LOGTIDE_DSN` (server-side) and `PUBLIC_LOGTIDE_DSN` (client-side browser)
  - Removed custom `internal-logging-plugin.ts` request/response hooks - replaced entirely by `@logtide/fastify` lifecycle hooks
  - Removed `getInternalLogger()` / `LogTideClient` pattern - replaced by `hub.captureLog()` singleton from `@logtide/core`

### Security

- **fast-xml-parser DoS vulnerability**: Bumped override to `>=5.3.6` to fix entity expansion DoS in DOCTYPE (CVE in versions >= 4.1.3, < 5.3.6)
- **Read endpoint protection**: All query, traces, dashboard, correlation, and stats endpoints now reject write-only API keys with 403 Forbidden
- **Origin allowlist validation**: Wildcard subdomain matching correctly parses URL hostnames from browser Origin headers

### BREAKING CHANGES

- **API key default type changed to `write`**: All existing API keys are migrated to write-only. If you have server-side integrations that query logs via API key, update those keys to `full` type in project settings. Client-side ingestion keys continue to work unchanged.
- **Database migration required**: Run migration `024_api_key_scopes.sql` which adds `type` and `allowed_origins` columns to `api_keys` table.

---

## [0.6.1] - 2026-02-14

### Added

- **ClickHouse Storage Engine**: Full ClickHouse support as an alternative to TimescaleDB
  - New `@logtide/reservoir` package - pluggable storage abstraction with a unified API for both engines
  - Factory pattern: `StorageEngineFactory.create('timescale'|'clickhouse', config)` for engine selection
  - Engine configured via `STORAGE_ENGINE` environment variable (`timescale` or `clickhouse`)
  - ClickHouse-specific optimizations: `PREWHERE` clauses, `async_insert`, `ngrambf_v1` indexes for full-text search
  - TimescaleDB-specific optimizations: `UNNEST` batch inserts, `pg_trgm` trigram indexes, connection pool error handling
  - Span and trace ingestion support on both engines
  - 26 integration tests running against both engines via Docker

- **Full Log Query Migration to Reservoir**: All log operations now go through the storage abstraction layer
  - Migrated: query, alerts, dashboard, admin, retention, baseline calculator, ingestion, correlation
  - Engine-type branching for continuous aggregates (TimescaleDB fast path, ClickHouse raw fallback)
  - Added `topValues`, `fromExclusive`/`toExclusive` bounds, and `getEngineType()` to reservoir API
  - Conditional `drop_chunks` for retention (TimescaleDB only)

### Fixed

- **Log Context upper bound**: `getLogContext` "after" query was using `new Date()` as upper bound, which excluded future-timestamped logs

### Performance

- **Slow admin queries on large datasets**: Removed `COUNT(*)` full scans, switched to continuous aggregates, reduced default time windows, added caching
- **ClickHouse query engine**: DateTime64(3) handling for correct millisecond precision, `hasToken()` fallback to `positionCaseInsensitive()` for needles with special characters
- **TimescaleDB engine**: Removed redundant `idx_project_time` index, added `span_id` index, UNNEST-based batch inserts
- **ClickHouse engine**: Removed `LowCardinality` on `project_id`, added `span_id` index, `IS NOT NULL` parity with TimescaleDB, empty array validation guards

### Tests

- Added platform timeline and active issues endpoint tests
- Added reservoir integration tests: `topValues`, exclusive bounds, span/trace operations (both engines)

---

## [0.6.0] - 2026-02-12

### Added

- **Host Security Detection Packs**: 3 new pre-built detection packs for host-based security monitoring (15 rules total, all MITRE ATT&CK mapped)
  - **Antivirus & Malware Pack** (`antivirus-malware`): Malware detection (ClamAV FOUND patterns), AV scan failures, webshell in web directories (compound condition), outdated virus signatures, quarantine/removal failures
  - **Rootkit Detection Pack** (`rootkit-detection`): Rootkit identification (rkhunter/chkrootkit), hidden processes, system binary tampering (checksum mismatch), suspicious kernel modules, promiscuous network interfaces
  - **File Integrity Monitoring Pack** (`file-integrity`): Critical system file changes (/etc/passwd, /etc/shadow, /boot), SSH config modifications, web directory file changes, cron job tampering, mass file changes (ransomware indicator)
  - All rules use `logsource.product: linux` for proper scoping
  - Compound conditions (`selection_malware and selection_path`) on webshell and FIM rules to reduce false positives
  - Integration test script (`testing-scripts/host-security-packs-test.ts`) with 28 assertions covering enable/disable lifecycle, sigma rule generation, MITRE mapping, log ingestion, and cleanup

### Fixed

- **Sigma API missing tags and MITRE fields**: `getSigmaRules` (list) and `getSigmaRuleById` (detail) were not including `tags`, `mitreTactics`, and `mitreTechniques` in the camelCase response transformation - fields were stored correctly in the DB but silently dropped from API responses. Also fixed the same gap in `importSigmaRule` return value.

- **Keyboard Shortcuts for Power Users** (#42): Comprehensive keyboard shortcuts system for faster navigation and actions
  - **Command Palette** (`Ctrl/Cmd+K`): Fuzzy search over pages and quick actions (toggle sidebar, reload, toggle theme, show shortcuts). Search trigger button with shortcut hint in the header
  - **Help Modal** (`?`): Grouped list of all available shortcuts with platform-aware key display (⌘ on Mac, Ctrl on Windows)
  - **Sequence Navigation** (`G then D/S/A/P/T/E/R/X`): GitHub-style two-key navigation to Dashboard, Logs, Alerts, Projects, Traces, Security, Errors, Settings
  - **Search Page Shortcuts**: `/` focus search input, `J/K` navigate logs with visual highlight, `Enter` expand/collapse selected log, `R` refresh results
  - **Dashboard Shortcuts**: `R` refresh dashboard data
  - **Global Shortcuts**: `Ctrl/Cmd+/` go to search / focus search input, `Ctrl/Cmd+B` toggle sidebar, `Escape` close modals
  - **Discoverability**: First-time toast notification, shortcut hints in command palette items, `⌘K`/`Ctrl+K` badge in header
  - Input-aware: shortcuts suppressed when typing in inputs, textareas, or comboboxes

- **Admin Dashboard Revision**: Complete redesign of the admin panel for platform-level observability
  - **Dashboard home**: 4 health status cards (system health, ingestion rate, active issues, total logs), platform activity chart (24h timeline of logs/detections/spans), 8 stat cards (users, orgs, projects, ingestion, alerts, queues, database, redis), top organizations and projects tables
  - **System Health page** (`/dashboard/admin/system-health`): Database/connection pool/Redis diagnostics, database tables overview, TimescaleDB compression stats with progress bars, continuous aggregates health with staleness indicators, storage & performance metrics, worker queue details
  - **Slow queries monitoring**: Active running queries table (from `pg_stat_activity`) with duration color-coding, historical slowest queries table (from `pg_stat_statements` when available)
  - **Platform timeline chart**: ECharts area chart with 3 series (logs, detections, spans) using continuous aggregates for fast queries
  - 5 new backend endpoints: `platform-timeline`, `active-issues`, `compression`, `continuous-aggregates`, `slow-queries`

- **PII Masking at Ingestion**: Automatic detection and masking of sensitive data in log entries before storage (GDPR-compliant, data never touches disk unmasked)
  - **Phase 1 - Content patterns**: Built-in regex rules for email, credit card, phone (US), SSN, IPv4, API keys/secrets
  - **Phase 2 - Field name masking**: Scans metadata JSON keys (`password`, `token`, `secret`, `authorization`, etc.) and masks their values
  - **Phase 3 - Custom rules**: Users can define org-level or project-level regex patterns and field name lists
  - Three masking strategies: `mask` (partial - `u***@domain.com`), `redact` (full - `[REDACTED_EMAIL]`), `hash` (SHA-256 with per-org salt - `[HASH:abc123...]`)
  - REST API: `GET/POST/PUT/DELETE /api/v1/pii-masking/rules` + `POST /api/v1/pii-masking/test`
  - Settings UI at `/dashboard/settings/pii-masking` with rule management, enable/disable switches, action dropdowns, and live test panel (before/after preview)
  - Built-in rules disabled by default - users opt-in per rule from the UI
  - Project-level rules override org-level rules with the same name
  - Database migration `021_add_pii_masking` (`pii_masking_rules` + `organization_pii_salts` tables)

- **Timeline Event Markers**: Visual indicators on the Logs Timeline chart showing when alerts or security detections occurred
  - Scatter circle markers overlaid on the existing chart at matching hourly buckets
  - Red circles for alert triggers, purple for security detections, larger when both in same hour
  - Hover tooltip shows alert rule names, log counts, and detection severity breakdown
  - "Events" toggle in legend to show/hide markers
  - Backend endpoint `GET /api/v1/dashboard/timeline-events` queries `alert_history` + `detection_events_hourly_stats` (with raw fallback)
  - Graceful degradation: chart unchanged when no events exist

- **Rate-of-Change Alerts**: Baseline-based anomaly detection that compares current log volume against historical patterns, triggering when deviation exceeds a configurable multiplier
  - **4 baseline methods**: `same_time_yesterday`, `same_day_last_week`, `rolling_7d_avg` (default), `percentile_p95` - all computed on-the-fly from `logs_hourly_stats` continuous aggregate
  - **Anti-spam**: Sustained check (configurable minutes before firing), cooldown period (default 60min), minimum baseline value guard (ignores low-traffic noise)
  - **Smart defaults**: 3x deviation multiplier, 10 min baseline, 60min cooldown, 5min sustained check
  - Frontend: Alert type toggle (Threshold / Rate of Change), baseline method picker with descriptions, deviation multiplier slider, collapsible advanced settings (min baseline, cooldown, sustained)
  - History display: "Anomaly" badge for rate-of-change alerts, baseline metadata (current rate vs baseline, deviation ratio, method used)
  - Email subject line: `[Anomaly] rule - Nx above baseline` (vs `[Alert]` for threshold)
  - Webhook payload includes `baseline_metadata` and `event_type: "anomaly"` for rate-of-change alerts
  - Zod validation: rate-of-change requires `baselineType` + `deviationMultiplier`, multiplier range 1.5–20
  - Database migration `022_add_rate_of_change_alerts` (adds columns to `alert_rules` + `baseline_metadata` JSONB to `alert_history`)
  - 19 new tests (routes, baseline calculator, service dispatching, validation) - 105 total alert tests passing

- **Version Update Notifications**: Admin dashboard banner that checks GitHub releases for new versions
  - Backend endpoint `GET /api/v1/admin/version-check` proxies GitHub Releases API with 6-hour cache (via CacheManager)
  - Compares current `package.json` version against latest stable and beta releases using semver
  - Release channel setting (`stable` / `beta`) configurable from Admin Settings page, persisted as `updates.channel` in `system_settings`
  - Blue "Update available" banner with version comparison and direct link to release, or green "Up to date" indicator
  - Dynamic version in `/health` endpoint (replaced hardcoded string with `package.json` read)

### Fixed

- **UI layout fixes**: Fixed Badge components stretching to fill container width in alert history detection cards and other grid layouts

- **Client errors returning 500 instead of 4xx**: Multiple API routes were returning Internal Server Error for invalid client input
  - Global error handler now detects Fastify validation errors (`FST_ERR_VALIDATION`) as 400 even when `statusCode` is missing
  - SIEM routes (10 endpoints): `z.parse()` failures were caught as 500 - now return 400 with validation details
  - Exceptions routes (8 endpoints): same `z.parse()` pattern - now return 400
  - OTLP content-type parsers: gzip decompression errors now set `statusCode: 400` instead of falling through to 500
  - Retention route: fixed `error.name === 'ZodError'` check to use `instanceof` for reliability

- **Log Context metadata expanding dialog infinitely**: Opening metadata in the Log Context dialog caused horizontal overflow, stretching the dialog indefinitely. Added `max-w-full` to `<pre>` blocks and `overflow-hidden` to log entry containers so metadata scrolls within its bounds

- **Email logo not rendering in some clients**: Switched logo URLs from `.svg` to `.png` - many email clients (Outlook, Gmail) don't support SVG in `<img>` tags

- **Client errors (4xx) logged as ERROR**: The `onError` hook in the internal logging plugin was logging all errors at `error` level regardless of status code - a 415 Unsupported Media Type would appear as a critical error in the dashboard. Now 4xx errors are logged as `warn`, 5xx as `error`. Also added `skipPaths` to the `onError` hook to avoid logging noise from ingestion endpoints.

- **Continuous Aggregates showing "Refresh: unknown"**: Fixed backend query reading `schedule_interval` from JSONB `config` field instead of the direct column on `timescaledb_information.jobs`

- **HealthStats type mismatch**: Frontend had `'up'|'down'` status values while backend uses `'healthy'|'degraded'|'down'`; also missing `pool` property and `'not_configured'` redis status

- **Admin panel consistency fixes**:
  - Added admin guard (`is_admin` check + redirect) to Users, Organizations, and Auth Providers pages - previously only checked server-side
  - Replaced unsafe click-to-confirm delete patterns (3-5s timeout) with proper `AlertDialog` confirmation modals on Projects list, Project detail, and Organization detail pages
  - Replaced browser `confirm()` in Auth Providers with `AlertDialog`
  - Replaced custom overlay modal in Organization detail with standard `AlertDialog` component
  - Fixed `window.location.href` navigation (full page reload) with SvelteKit `goto()` in Organization detail and Project detail pages
  - Fixed Svelte 4 `authStore.subscribe()` pattern in Auth Providers to use reactive `$authStore`

- **Charts not resizing on sidebar toggle**: ECharts instances (LogsChart, TimelineWidget, SeverityPieChart, MitreHeatmap, ServiceMap, PreviewTimeline) stayed at previous size when toggling the sidebar or changing content density - replaced `window.resize` listener with `ResizeObserver` on chart containers

- **Notification click navigating to wrong organization**: Clicking a notification while viewing a different organization led to "not found" errors - now auto-switches to the notification's organization before navigating

### Performance

- **PII masking zero-cost when disabled**: Cache hit is a single `Map.get()` + timestamp check (~0.001ms), returns immediately when no rules are enabled
- **Compiled regex reuse**: Content rules use `lastIndex = 0` reset instead of `new RegExp()` per string - eliminates ~6000 object allocations per 1000-log batch
- **Hot path allocation reduction**: Ingestion path skips path-tracking arrays and template string building (`trackPaths=false`), uses `Object.keys()` instead of `Object.entries()`
- **Credit card regex rewrite**: Replaced greedy `(?:\d[ -]*?){13,19}` (backtracking-prone, false positives on any 13+ digit sequence) with specific pattern matching `XXXX-XXXX-XXXX-XXXX` format or known issuer prefixes (Visa/MC/Amex/Discover)
- **Early exit for simple messages**: Skips all regex evaluation for strings <6 chars or containing only `[a-zA-Z0-9 _-]`
- **In-memory rule cache**: 5-min TTL per org+project combination, invalidated on CRUD operations
- **ReDoS protection**: Custom regex patterns validated with `safe-regex2`, lookahead/lookbehind blocked, quantifiers capped at 100

---

## [0.5.5] - 2026-02-06

### Fixed

- **Detection Category Filter Validation Error**: Fixed `querystring/category must match exactly one schema in oneOf` on `/api/v1/siem/detections`
  - Replaced `oneOf` schema (string | array) with simple `type: array` - Fastify auto-coerces single values to arrays
  - Aligned Zod validation schema to match

### Performance

- **Admin Dashboard 31s → ~1s**: Fixed all admin stats endpoints causing dashboard timeout on 50M+ logs
  - `/api/v1/admin/stats/logs`: Switched to `logs_daily_stats` continuous aggregate for top orgs/projects/per-day (37s → 31ms), `approximate_row_count()` for total (677ms → 56ms)
  - `/api/v1/admin/stats/database`: Replaced 2x `COUNT(*)` full scans with `approximate_row_count()` + `pg_class.reltuples`, single parallel batch (1.4s → 180ms)
  - `/api/v1/admin/stats/performance`: Changed `created_at` filter to `time` for chunk pruning (793ms → 160ms), parallelized all queries
  - All 6 queries per endpoint now run via `Promise.all()` instead of sequentially

- **Error Group Logs Timeout**: Fixed `/api/v1/error-groups/:id/logs` statement timeout on large datasets
  - Added `logs.time` bounds (`firstSeen`/`lastSeen`) to enable TimescaleDB chunk pruning on the hypertable JOIN
  - Removed expensive `COUNT(*)` query - uses `error_groups.occurrence_count` (maintained by trigger) instead
  - Eliminated redundant group fetch (reuses data already loaded for authorization check)

---

## [0.5.4] - 2026-02-06

### Added

- **Detection Pack Category Routing**: Detection pack results now appear in the correct UI section based on category
  - `security` packs → Security/SIEM dashboard (unchanged)
  - `reliability` / `database` packs → Errors page, new "Detections" tab
  - `business` packs → Alerts page, new "Detections" tab
  - Manual/SigmaHQ Sigma rules default to `security` category
  - Added `category` column to `sigma_rules` and `detection_events` tables (migration 020)
  - Security dashboard and incident auto-grouping now scoped to `category = 'security'` only
  - API supports filtering detection events by category

### Fixed

- **Exception Detection for `metadata.error`**: Errors serialized as `{ name, message, stack }` in log metadata are now detected and parsed
  - Previously only `metadata.exception` (structured format) was checked
  - Common Node.js error serialization pattern (`metadata.error.stack`) was being missed entirely
  - Falls back through: `metadata.exception` → `metadata.error.stack` → message text parsing

- **Exception Details Dialog `[object Object]`**: Fixed fallback view rendering `[object Object]` instead of error message
  - When `metadata.error` is a nested object (e.g. `{ name, message, stack }`), the dialog now flattens it
  - Correctly extracts and displays `message`, `stack`, and `name` from nested error objects

- **Onboarding Race Condition**: Fixed `duplicate key` crash when two concurrent requests create onboarding state
  - `getOnboardingState` now uses `INSERT ... ON CONFLICT DO NOTHING` to handle concurrent inserts
  - Re-fetches state after conflict to return the existing record

- **Internal Org Missing Members**: Fixed `@logtide-internal` organization not assigning admin users as members
  - `bootstrapInternalLogging` now inserts owner into `organization_members` when creating the org
  - On every startup, ensures all admin users are members of the internal org

- **Unwanted Email/Webhook Notifications**: Fixed notifications being sent even when no notification channels are configured
  - Legacy `email_recipients` and `webhook_url` fields on alert rules were still being used at dispatch time
  - Notification job now only uses the notification channels system (`notification_channels` table) to determine recipients
  - Legacy fields remain in the database schema but are no longer read during notification processing

- **Email Logo Not Rendering**: Replaced broken base64-encoded logo with hosted SVG URLs
  - Email clients were not displaying the embedded base64 image
  - Logo now served from `https://logtide.dev/logo/dark.svg` (light backgrounds)
  - Removed `logo-base64.txt` and simplified logo module

- **Ingestion JSON Parse Errors Returning 500**: Malformed JSON in ingestion requests now correctly returns 400 Bad Request
  - Added global error handler to propagate `statusCode` from content type parser errors
  - Invalid JSON/NDJSON payloads no longer cause Internal Server Error responses

---

## [0.5.3]  - 2026-02-04

### Added

- **Hostname Filter for Syslog Sources**: See which machine each log comes from (#80)
  - Hostname automatically extracted from `hostname`, `host`, `_HOSTNAME` (journald), or `kubernetes.host`
  - New **Hostnames** filter dropdown in log search page
  - Hostname displayed in log table under service badge (e.g., `nginx @proxmox-node-1`)
  - Click hostname to filter logs from that specific machine
  - New `/api/v1/logs/hostnames` endpoint for distinct hostnames

### Fixed

- **Log Retention on Compressed Chunks**: Fixed retention cleanup not deleting logs from TimescaleDB compressed chunks
  - Retention service now automatically decompresses chunks before deleting old logs
  - Identifies only chunks containing data for the specific organization (not all chunks)
  - Compressed chunks are re-compressed automatically by TimescaleDB's compression policy
  - Fixes issue where per-org retention settings were ignored for data older than `compress_after` interval

- **Fluent Bit Kubernetes Metadata**: Fixed service showing as "unknown" when using Fluent Bit DaemonSet in Kubernetes (#118)
  - Service name now correctly extracted from nested `kubernetes.container_name`
  - Falls back to `kubernetes.labels.app` or `kubernetes.labels['app.kubernetes.io/name']`
  - Full Kubernetes metadata (pod_name, namespace_name, labels) preserved in log metadata
  - No Fluent Bit config changes required - works out of the box

### Performance

- **Database Performance Monitoring**: Major optimizations for large-scale deployments (30M+ logs)
  - **log_identifiers table optimization** (Migration 018):
    - Converted to TimescaleDB hypertable with daily partitioning
    - Enabled automatic compression (80%+ space reduction)
    - Removed 5+ GB of unused indexes (0 scans in production)
    - Filtered out redundant org_id/project_id identifiers (~31% space savings)
    - Expected: 10 GB → 1-2 GB storage, 2-5x faster queries
  - **Continuous aggregates for spans and detection events** (Migration 019):
    - `spans_hourly_stats` / `spans_daily_stats`: Pre-computed P50/P95/P99 latency, error rates per service
    - `detection_events_hourly_stats` / `detection_events_daily_stats`: SIEM dashboard metrics
    - `detection_events_rule_stats`: Top threats query optimization
    - 15 new indexes for aggregate tables
    - Dashboard queries: 10-50x faster (seconds → milliseconds)
  - **Hybrid query architecture**:
    - Uses aggregates for historical data (>1 hour old)
    - Queries raw tables for recent data (real-time accuracy)
    - Parallel query execution with `Promise.all()`
  - **Admin monitoring endpoints**:
    - `getCompressionStats()`: Per-hypertable compression metrics
    - `getAggregateStats()`: Continuous aggregate health monitoring
  - **Massive data seeding script** (`npm run seed:massive`):
    - Generates 30M logs, 1M spans, 100K detection events
    - Uses PostgreSQL `generate_series` for maximum performance
    - Useful for performance testing and benchmarking

---

## [0.5.2] - 2026-02-03

### Security

- **Fastify Security Vulnerabilities**: Upgraded Fastify from 4.x to 5.7.3+ to fix critical CVEs
  - CVE: Content-Type header tab character allows body validation bypass (fixed in 5.7.2)
  - CVE: DoS via Unbounded Memory Allocation in sendWebStream (fixed in 5.7.3)
  - Updated all @fastify/* plugins to compatible v5 versions

### Fixed

- **API Batch Request Limit**: Fixed `logIds must NOT have more than 100 items` error in log search tail mode
  - `getLogIdentifiersBatch` now automatically splits requests into batches of 100
  - Supports up to 1000 logs in tail mode without errors
  - Batches executed in parallel for performance

- **Unicode Escape Sequences**: Fixed `unsupported Unicode escape sequence` error during log ingestion
  - Sanitizes `\u0000` (null characters) from log data before PostgreSQL insertion
  - Affects message, service, metadata, trace_id, and span_id fields

- **POST Requests Without Body**: Fixed CDN/proxy compatibility issues with empty POST requests
  - `disablePack`: Now sends `organizationId` in request body instead of query string
  - `notification-channels/test`: Now sends `organizationId` in request body
  - `resendInvitation`, `testConnection`, `leaveOrganization`: Now send empty `{}` body
  - Backend routes accept `organizationId` from body or query for backwards compatibility

---

## [0.5.1] - 2026-02-01

### Added

- **Notification Channels**: Configurable notification destinations for alerts and Sigma rules
  - Create and manage multiple notification channels per organization
  - Support for Email (SMTP) and Webhook channel types
  - Link channels to alert rules and Sigma rules
  - Channel testing before saving
  - UI for channel management in settings

### Changed

- **UI Space Optimization**: Maximize content area for better log visibility (#108)
  - Reduced excessive margins and padding around main content
  - Log lines wrap less frequently on standard screens
  - Better use of available screen real estate

### Fixed

- **Invitation Email Resend**: Fixed SMTP invitation resend functionality (#111)
  - Updated invitation API endpoints structure
  - Refactored email generation for invitations

---

## [0.5.0] - 2026-01-31

### Added

- **Terminal Log View**: Alternative terminal-style visualization for logs
  - Toggle between Table and Terminal views in the search page
  - Monospace font with ANSI-style color coding by log level
  - Format: `[timestamp] [LEVEL] [service] message`
  - Full light/dark mode support
  - Auto-scroll with Live Tail integration
  - Text selectable for easy copy/paste
  - View preference persisted in session storage
  - Accessible with ARIA attributes for screen readers

- **Detection Packs**: Pre-configured Sigma rule bundles for common use cases (#88)
  - Gallery dialog to browse and enable detection packs
  - One-click deployment of curated security rules
  - Customization options for pack rules
  - Logsource product set to 'any' for broader applicability

- **Event Correlation**: Link related logs by identifier (#89)
  - Correlate events by `request_id`, `trace_id`, `user_id`, or custom fields
  - Automatic identifier extraction from log metadata
  - UI with loading states and configuration links
  - Click any identifier to find all related logs

- **Alert Preview "Would Have Fired"**: Test alerts before enabling (#91)
  - Preview which logs would trigger an alert rule
  - Analyze historical data to validate alert conditions
  - Dark mode support for preview UI

- **Optional Redis Dependency**: Redis is now optional for simpler deployments (#90)
  - PostgreSQL-based job queues using `graphile-worker` when Redis is unavailable
  - PostgreSQL `LISTEN/NOTIFY` for real-time log streaming (live tail)
  - In-memory rate limiting fallback when Redis is not configured
  - Queue abstraction layer with adapter pattern (BullMQ for Redis, graphile-worker for PostgreSQL)
  - New `docker-compose.simple.yml` for Redis-free deployments
  - Automatic backend selection based on `REDIS_URL` environment variable
  - Graceful degradation: caching disabled, rate limiting in-memory, jobs via PostgreSQL

- **Queue System Architecture**: Unified queue interface supporting multiple backends
  - `IQueueAdapter` and `IWorkerAdapter` interfaces for queue operations
  - `QueueSystemManager` singleton with queue/worker instance caching
  - Proper resource cleanup on shutdown (closes all cached queue/worker instances)
  - Type-safe job processors with `IJob<T>` generic interface

### Changed

- **Configuration**: `REDIS_URL` is now optional
  - If not set, backend automatically uses PostgreSQL alternatives
  - Existing deployments with Redis continue to work unchanged
  - Health check endpoint reports Redis as `not_configured` when unavailable

- **Cache System**: Graceful handling of missing Redis
  - All cache operations return `null` when Redis unavailable
  - No errors thrown, application continues without caching
  - SigmaHQ GitHub client works without Redis (skips caching)

- **Authentication**: Token retrieval refactored to use localStorage

### Fixed

- **Log Context Modal Reopening**: Fixed modal reopening after close when opened via URL params
  - Closing the modal now clears `logId` and `projectId` from URL
  - Prevents effect from re-triggering and reopening the dialog

- **Exception Details from Metadata**: Error info in log metadata now displayed in Exception Details dialog
  - Previously showed "No exception found" when error data was in metadata field
  - Now extracts and displays `stack`, `reason`, `message`, `error` fields from metadata
  - Shows context fields (`env`, `service`, `version`, `hostname`) in a grid
  - Copy button for stack trace
  - Fallback view when no parsed exception exists in database

- **WebSocket Memory Leak**: Fixed potential memory leak in live tail WebSocket handler
  - Added proper socket cleanup in error handler
  - `safeSend` helper prevents sending to closed sockets
  - Race condition fix with `isSocketOpen` tracking

- **SQL Injection Prevention**: Fixed potential SQL injection in notification publisher
  - Removed manual quote escaping, using Kysely parameterized queries

### Documentation

- Updated deployment docs for Redis-optional configuration
- Added `docker-compose.simple.yml` example for minimal deployments

---

## [0.4.2] - 2026-01-15

### Added

- **Clipboard Utility**: Centralized `copyToClipboard` function (#102)
  - Unified copy behavior across all components
  - Proper fallback for older browsers
  - Updated copy functions in API key, log detail, and trace components

- **Config Validation Tests**: Added test coverage for configuration validation

### Fixed

- **Documentation**: Fixed `api_key_secret` in `.env.example`
- **Documentation**: Added `map_syslog_level.lua` download command to README (#96)
- **Documentation**: Fixed OTLP endpoint URLs in docs (#87)
- **Docker**: Added more configuration info in `docker-compose.yml`

---

## [0.4.1] - 2026-01-10

### Added

- **Exception Parsers**: Multi-language stack trace parsing (#84)
  - PHP exception parser with frame extraction
  - Go panic/stack trace parser
  - Node.js Error parser with V8 stack format
  - Python traceback parser
  - Java exception parser with cause chain support
  - Comprehensive test coverage for all parsers

### Changed

- **Dependencies**: Bump @sveltejs/kit (#86)

### Fixed

- **Dependencies**: Update devalue package to 5.6.2
- **OTLP URLs**: Fixed endpoint URLs in ApiKeyStep, EmptyDashboard, and EmptyTraces components

---

## [0.4.0]

### Added

- **Substring Search Mode**: Find text anywhere in log messages (#68)
  - New search mode dropdown in the Logs Search page
  - **Full-text** mode: Word-based search with stemming (default, existing behavior)
  - **Substring** mode: Find partial matches anywhere in messages (e.g., "bluez" in "spa.bluez5.native")
  - Powered by PostgreSQL `pg_trgm` extension with GIN trigram index for fast performance
  - Admin settings to configure default search mode system-wide
  - Search mode preference saved per-session in browser
  - 10 new integration tests for substring search

- **Clickable Dashboard Elements**: Interactive navigation from dashboard (#67)
  - Recent errors, top services, and other dashboard items are now clickable
  - Clicking an item navigates to the corresponding search page with pre-applied filters
  - Improved discoverability and workflow efficiency

- **Enhanced Exception & Stack Trace Visualization**: Better debugging experience (#23)
  - Auto-detect stack traces from multiple languages (Node.js, Python, Java, Go, PHP)
  - Parse traces into structured frames with file, line, function, and column information
  - Syntax highlighting for better readability
  - Exception type badges (e.g., "TypeError", "ValueError")
  - Collapsible frames showing top 3-5 by default
  - Copy functionality for traces and individual frames
  - Error grouping by stack trace fingerprint with frequency tracking

- **Customizable Log Retention Policy**: Per-organization retention settings
  - Configure retention period per organization
  - Admin UI for managing retention policies
  - Background worker for automatic log cleanup

### Changed

- **Project Rebranding**: LogWard renamed to LogTide ([discussion](https://github.com/orgs/logtide-dev/discussions/81))
  - Name change due to trademark conflict with a European supply chain software company
  - New name reflects the platform's mission: "Log" for what we manage, "Tide" for the continuous flow of observability data
  - All references updated across codebase, documentation, and UI

- **Improved Custom Time Range Picker**: Stateful time selection (#72)
  - Custom time range fields now pre-populated with values from recently used presets
  - Previously entered date/time values preserved when switching between preset and custom modes
  - Quick adjustments without complete re-entry of time ranges
  - Better UX for power users who frequently adjust time windows

### Fixed

- **Export All Pages**: Log export now includes all matching logs (#71)
  - CSV and JSON exports previously only captured logs from the current visible page (~25 entries)
  - Export now retrieves all logs matching the current filters across all pages
  - No more manual merging of multiple exports required

### BREAKING CHANGES

Due to the rebrand from LogWard to LogTide, the following changes require action when upgrading:

**Environment Variables (rename in your `.env` file):**
| Old Variable | New Variable |
|-------------|--------------|
| `LOGWARD_PORT` | `LOGTIDE_PORT` |
| `LOGWARD_BACKEND_IMAGE` | `LOGTIDE_BACKEND_IMAGE` |
| `LOGWARD_FRONTEND_IMAGE` | `LOGTIDE_FRONTEND_IMAGE` |

**Fluent Bit Configuration (if using custom config):**
- Internal variables in `fluent-bit.conf` renamed: `${LOGWARD_API_KEY}` → `${LOGTIDE_API_KEY}`, `${LOGWARD_API_HOST}` → `${LOGTIDE_API_HOST}`
- If you're using the default config from the repo, just pull the new version
- The `.env` variable `FLUENT_BIT_API_KEY` remains unchanged

**Database Defaults (only affects new installations):**
- Default database name: `logward` → `logtide`
- Default database user: `logward` → `logtide`
- Existing installations can keep the old names by setting `DB_NAME` and `DB_USER` explicitly

**Docker (update your docker-compose overrides if any):**
- Container names: `logward-*` → `logtide-*` (e.g., `logward-backend` → `logtide-backend`)
- Network name: `logward-network` → `logtide-network`
- Default images: `logward/backend` → `logtide/backend`, `logward/frontend` → `logtide/frontend`
- GHCR images: `ghcr.io/logward-dev/logward-*` → `ghcr.io/logtide-dev/logtide-*`

**Service Names:**
- Internal service names changed from `logward-backend`/`logward-worker` to `logtide-backend`/`logtide-worker`
- This affects logs if you filter by service name

**SMTP Default:**
- Default sender: `noreply@logward.local` → `noreply@logtide.local`
- Override with `SMTP_FROM` if you have a custom sender

**Migration Guide:**
1. Stop your containers: `docker compose down`
2. Update your `.env` file with renamed variables
3. Pull new images: `docker compose pull`
4. Start containers: `docker compose up -d`
5. Data is preserved - no database migration needed

- **Website Separation**: Homepage and documentation moved to dedicated website
  - Landing page and all documentation pages moved to [logtide.dev](https://logtide.dev)
  - App homepage now redirects to `/dashboard` (authenticated) or `/login` (unauthenticated)
  - All internal `/docs` links updated to external `https://logtide.dev/docs`
  - Navbar, Footer, and empty state components updated with external documentation links
  - Cleaner separation between marketing website and application

### Removed

- **Documentation Pages**: Removed 24 documentation pages from the app
  - Getting Started, API Reference, SDK docs (Node.js, Python, Go, PHP, Kotlin, C#)
  - Migration guides (Datadog, Splunk, ELK, Loki, SigNoz)
  - Authentication, Deployment, Architecture, Contributing guides
  - All documentation now available at [logtide.dev/docs](https://logtide.dev/docs)

- **Documentation Components**: Removed docs-specific UI components
  - DocsSidebar, DocsTableOfContents, CodeBlock, Breadcrumbs components removed
  - These components are now part of the dedicated website project

## [0.3.3] - 2026-01-02

### Added

- **LDAP Authentication**: Enterprise directory integration for user authentication (#58)
  - LDAP/Active Directory server configuration via environment variables
  - Bind DN and search filter customization
  - Automatic user provisioning on first login
  - Secure LDAPS (SSL/TLS) support

- **OpenID Connect (OIDC)**: SSO integration with identity providers (#58)
  - Support for any OIDC-compliant provider (Authentik, Keycloak, Okta, Auth0, etc.)
  - Automatic discovery via `.well-known/openid-configuration`
  - Configurable scopes and claims mapping
  - Silent token refresh for seamless sessions

- **Initial Admin via Environment Variables**: Bootstrap admin account on first deployment (#58, #57)
  - Set `INITIAL_ADMIN_EMAIL`, `INITIAL_ADMIN_PASSWORD`, `INITIAL_ADMIN_NAME` in `.env`
  - Auto-generates secure password if not provided (displayed in logs)
  - Only creates admin if no users with login credentials exist
  - Safe to leave configured - ignored after first user creation

- **Disable Sign-ups**: Control user registration for private deployments (#58)
  - Set `DISABLE_SIGNUPS=true` to prevent new user registration
  - Existing users and external auth (LDAP/OIDC) unaffected
  - Useful for invitation-only or enterprise deployments

- **Auth-free Mode for Home Labs**: Simplified single-user access (#58)
  - Set `AUTH_FREE_MODE=true` to bypass authentication entirely
  - Automatically uses first available organization
  - Perfect for home lab and development environments
  - Warning displayed in UI when enabled

- **ARM64 / Raspberry Pi Support**: Full support for ARM-based deployments (#58)
  - LogTide images built for both `linux/amd64` and `linux/arm64`
  - Native support for Raspberry Pi 3/4/5 (64-bit OS)
  - Configurable Fluent Bit image via `FLUENT_BIT_IMAGE` environment variable
  - Documentation for ARM64-specific Fluent Bit registry (`cr.fluentbit.io`)

### Changed

- **Fluent Bit**: Updated default version from `latest` to `4.2.2`
  - All documentation updated with pinned version
  - ARM64 alternative documented in all code examples

### Fixed

- **Mobile Navigation Menu**: Fixed hamburger menu button not working on mobile devices (#69)
  - Added `mobileMenuOpen` state to track menu visibility
  - Hamburger button now opens a sliding drawer with full navigation
  - Mobile menu includes all navigation items, organization switcher, and onboarding checklist
  - Smooth slide-in animation with backdrop overlay
  - Menu closes when clicking outside, pressing Escape, or navigating to a new page
  - Added mobile sidebar for documentation pages with "Menu" button

- **Services Dropdown in Log Search**: Fixed services combo box only showing services from current page (#66)
  - New `GET /api/v1/logs/services` endpoint returns all distinct services within the time range
  - Services dropdown now loads from API instead of deriving from current page logs
  - Services remain visible when applying filters (no more disappearing options)
  - Services list sorted alphabetically for easier navigation
  - Auto-refresh when changing time range or project selection
  - Loading indicator while fetching services
  - Selected services persist when changing time range (shows "no logs" indicator if empty)
  - Reset filters correctly when switching organization

- **Journald Log Format Detection**: Automatic parsing of systemd-journald logs (#60)
  - Auto-detects journald format (`_SYSTEMD_UNIT`, `SYSLOG_IDENTIFIER`, `MESSAGE`, `PRIORITY`, etc.)
  - Extracts service name from `SYSLOG_IDENTIFIER` → `_SYSTEMD_UNIT` → `_COMM` → `_EXE`
  - Extracts actual message from `MESSAGE` field instead of showing raw JSON
  - Maps `PRIORITY` (0-7) to LogTide levels (critical/error/warn/info/debug)
  - Uses journald timestamp (`__REALTIME_TIMESTAMP`) when present (already UTC)

- **Syslog Level Mapping**: Improved handling of syslog severity levels (#60)
  - Automatic mapping of syslog levels (notice, alert, emerg) to LogTide levels
  - Case-insensitive level normalization
  - Fixes logs appearing as "unknown" level

- **OTLP Protobuf Parsing**: Proper binary protobuf support for OpenTelemetry (#60)
  - Added `@opentelemetry/otlp-transformer` for correct protobuf decoding
  - Fixes "Request body size did not match Content-Length" errors
  - JSON and Protobuf formats both fully supported

---

## [0.3.2] - 2025-12-22

### Fixed

- **SvelteKit 2 Compatibility**: Updated imports from `$app/stores` to `$app/state` and adjusted event handlers (#55)
  - Migrated deprecated `$app/stores` imports to the new `$app/state` module
  - Updated event handlers to use the new SvelteKit 2 patterns
  - Ensures compatibility with latest SvelteKit versions

- **Traces Page Navigation**: Fixed "Get API Key" button on empty traces page leading to 404 (#53)
  - Corrected navigation path from `/projects` to `/dashboard/projects`
  - Fixed navigation buttons on the 404 error page
  - Fixed feature tour links missing `/dashboard` prefix (search, alerts, traces, projects)
  - Fixed trace detail page "Back to Traces" navigation

- **Registration Error**: Fixed "Failed to fetch" error during user registration (#54, fixes #52)
  - Resolved network error that prevented new users from completing registration
  - Improved error handling in the registration flow

---

## [0.3.1] - 2025-12-19

### Changed

- **Security Policy**: Updated supported versions in SECURITY.md

---

## [0.3.0] - 2025-12-10

### Added

- **SIEM Dashboard**: Full-featured Security Information and Event Management interface
  - Security Dashboard with 6 real-time widgets:
    - Summary stats (total detections, incidents, open, critical)
    - Top threats chart (Sigma rules ranked by detection count)
    - Detection timeline (time-series visualization)
    - Affected services list
    - Severity distribution pie chart
    - MITRE ATT&CK heatmap (techniques across tactics matrix)
  - Incident List page with filtering (status, severity) and pagination
  - Incident Detail page with three tabs:
    - Detections: matched log events with field details
    - Comments: collaboration thread for incident response
    - History: full activity timeline of status changes
  - Incident status workflow (Open → Investigating → Resolved → False Positive)
  - Assignee management for incident ownership
  - PDF export for incident reports (print-based generation)
  - Real-time updates via SSE (Server-Sent Events)

- **C# / .NET SDK**: Official SDK for .NET 6/7/8 applications
  - Full documentation at `/docs/sdks/csharp`
  - Automatic batching with configurable size and interval
  - Retry logic with exponential backoff
  - Circuit breaker pattern for fault tolerance
  - Query API for searching and filtering logs
  - Trace ID context for distributed tracing
  - ASP.NET Core middleware for auto-logging HTTP requests
  - Dependency injection support
  - Thread-safe, full async/await support

- **IP Reputation & GeoIP Enrichment** (Backend ready, UI in incident detail)
  - IP reputation lookup integration
  - GeoIP data display with map visualization
  - Enrichment cards in incident detail view

- **Organization Invitations**: Invite users to join your organization
  - Send email invitations to new team members
  - Pending invitations management (view, resend, revoke)
  - Role assignment on invite (admin, member)
  - Invitation acceptance flow with automatic org membership
  - Invitation expiration handling

- **Horizontal Scaling Documentation**: Guide for scaling LogTide across multiple instances
  - Traefik reverse proxy configuration with load balancing
  - Docker Compose overlay for scaled deployments
  - Sticky sessions for SSE connections
  - Health check configuration for backend instances
  - Environment variables for scaling configuration

### Changed

- **Homepage**: Added Go and C# to "Works with your stack" section
- **SDK Overview**: Added C# SDK card with installation and features
- **Sidebar Navigation**: Added C# / .NET link to SDKs section
- **README**:
  - Added SIEM Dashboard screenshot
  - Added SIEM feature to Alpha features list
  - New dedicated section for SIEM Dashboard & Incident Management
  - Added C# SDK to SDKs table
  - Updated Kotlin SDK link to GitHub repository

### Fixed

- PDF export now properly connected in incident detail page (was missing `onExportPdf` prop)

---

## [0.2.4] - 2025-12-04

### Added

- **Syslog Integration Documentation**: New guide for collecting logs from infrastructure
  - Fluent Bit configuration for syslog UDP/TCP on port 514
  - Parsers for RFC 3164 (traditional) and RFC 5424 (modern) syslog formats
  - Lua script for mapping syslog severity to log levels
  - Device-specific guides: Proxmox VE, VMware ESXi, UniFi, pfSense, Synology
  - Credit to Brandon Lee / VirtualizationHowto for inspiration

- **Go SDK Documentation**: Official SDK docs at `/docs/sdks/go`
  - Installation, quick start, configuration options
  - Logging methods, error handling, OpenTelemetry integration
  - HTTP middleware examples (standard library, Gin)

- **Documentation Restructure**
  - New "Integrations" section in docs sidebar (Syslog, OpenTelemetry)
  - Go SDK added to SDK overview and sidebar

### Changed

- **Docker Compose**: Improved container orchestration
  - Worker now depends on backend health (fixes migration race condition)
  - Redis healthcheck fixed with proper authentication
  - Updated all docker-compose files (production, dev, README, docs)

- **Onboarding Flow**: Fixed "Skip tutorial" behavior
  - Skip now goes to organization creation (required step)
  - After creating org, redirects to dashboard instead of continuing tutorial
  - Added `skipAfterOrgCreation` flag to onboarding store

- **Runtime Configuration**: Fixed PUBLIC_API_URL build-time vs runtime issue
  - Components now use `getApiUrl()` for runtime configuration
  - API URL can be changed via environment variables without rebuild
  - Affected: ApiKeyStep, FirstLogStep, EmptyLogs, EmptyTraces, EmptyDashboard

### Fixed

- "Sign Up Free" link on landing page pointing to non-existent `/signup` (now `/register`)
- Skip tutorial redirect loop to `/onboarding`
- API URL in code examples showing localhost instead of configured URL

## [0.2.3] - 2025-12-03

### Added

- **Docker Image Publishing**: Automated CI/CD for container distribution
  - GitHub Actions workflow (`publish-images.yml`) for building and pushing images
  - Multi-platform builds (linux/amd64, linux/arm64)
  - Automatic semantic versioning tags (e.g., 0.2.3, 0.2, 0, latest)
  - **Docker Hub**: `logtide/backend`, `logtide/frontend`
  - **GitHub Container Registry**: `ghcr.io/logtide-dev/logtide-backend`, `ghcr.io/logtide-dev/logtide-frontend`
  - Triggered on git tags (`v*.*.*`) or manual workflow dispatch

- **Self-Hosting Documentation**: Comprehensive deployment guides
  - Updated README with inline `docker-compose.yml` example
  - New deployment docs with pre-built images as recommended method
  - Environment variables reference table
  - Production tips (version pinning, SSL, backups)

### Changed

- **docker-compose.yml**: Now uses pre-built images from Docker Hub by default
  - Configurable via `LOGTIDE_BACKEND_IMAGE` and `LOGTIDE_FRONTEND_IMAGE` environment variables
  - No local build required for self-hosting

- **Documentation**: Updated all docs pages
  - `/docs` - Quick start with full docker-compose.yml inline
  - `/docs/getting-started` - Installation with pre-built images
  - `/docs/deployment` - Removed install.sh references, added image registry info

## [0.2.2] - 2025-12-02

### Added

- **Onboarding Tutorial**: Comprehensive guided setup for new users
  - Multi-step wizard with progress tracking:
    - Welcome step with personalized greeting
    - Organization creation with validation
    - Project creation with environment presets (Production, Staging, Development, Testing)
    - API key generation with code examples (cURL, Node.js, Python, PHP, Kotlin)
    - First log verification with real-time detection
    - Feature tour highlighting key capabilities
  - Skip and resume functionality (persisted to localStorage)
  - Mobile responsive design
  - Full keyboard accessibility (ARIA labels, focus management)
  - Backend API: `GET/POST /api/v1/onboarding/state`

- **Empty State Components**: Helpful guidance when no data exists
  - `EmptyLogs`: Guidance for log search with quick actions
  - `EmptyTraces`: Trace collection setup instructions
  - `EmptyDashboard`: Getting started checklist for new users

- **User Onboarding Checklist**: Persistent progress tracking
  - Sidebar widget showing setup completion status
  - Automatic detection of completed steps
  - Quick navigation to incomplete tasks
  - Dismissible after completion

- **UI Enhancements**
  - `HelpTooltip` component for contextual help
  - `FeatureBadge` component for feature highlighting
  - `Progress` component for visual progress bars
  - `UserSettingsDialog` with tutorial restart option

### Changed

- **Testing Infrastructure**: Significantly expanded test coverage
  - Backend: 897 tests (up from 563), **77.34% coverage** (up from 71%)
  - E2E: ~70 Playwright tests across 10 test files
  - New E2E journeys: onboarding flow, empty states, accessibility
  - Mobile responsive testing with viewport simulation

### Fixed

- Improved organization context handling in dashboard navigation
- Better error states and loading indicators throughout the app

## [0.2.1] - 2025-12-01

### Added

- **Redis Caching Layer**: Comprehensive caching to minimize database load
  - CacheManager utility with type-safe keys and configurable TTLs
  - Session validation caching (30 min TTL, invalidated on logout)
  - API key verification caching (60 sec TTL, async last_used updates)
  - Query result caching with deterministic keys (60 sec TTL)
  - Trace and aggregation caching (5 min TTL)
  - Automatic cache invalidation on log ingestion
  - Admin API endpoints for cache management:
    - `GET /api/v1/admin/cache/stats` - Cache hit/miss statistics
    - `POST /api/v1/admin/cache/clear` - Clear all cache
    - `POST /api/v1/admin/cache/invalidate/:projectId` - Invalidate project cache
  - Configuration via `CACHE_ENABLED` and `CACHE_TTL` environment variables

- **Landing Page**: New public index page for the application

### Changed

- **Database Optimization**: Comprehensive optimizations for sub-100ms query latency
  - New composite indexes for common query patterns:
    - `idx_logs_project_level_time` (project + level filtering)
    - `idx_logs_project_service_time` (project + service filtering)
    - `idx_logs_project_service_level_time` (combined filtering)
    - `idx_logs_project_errors` (partial index for error logs)
  - TimescaleDB Continuous Aggregates:
    - `logs_hourly_stats` for dashboard timeseries (10-50x faster)
    - `logs_daily_stats` for historical analytics
  - Compression policy changed from 7 days to 1 day (90% storage reduction)
  - PostgreSQL tuning (parallel queries, shared_buffers, work_mem, WAL)
  - Connection pooling with environment-based sizing (5/10/20 connections)
  - Statement timeout protection (30s prod, 60s dev)
  - Admin health endpoint with pool statistics

### Performance

- Session validation: ~30x faster (cache hit)
- API key verification: ~20x faster (cache hit)
- Query results: ~10x faster (cache hit)
- Aggregations: ~50x faster (cache hit)
- Verified: 722,890 logs ingested at 7.40ms P95, 0% errors

### Fixed

- **Admin Panel**: Fixed double sidebar and footer issue (layout inheritance reset)
- **Admin Routes**: Fixed incorrect navigation paths (missing `/dashboard` prefix)
  - User Management links now correctly navigate to user details
  - Organization Management links now correctly navigate to organization details
  - Projects Management links now correctly navigate to project details

## [0.2.0] - 2025-11-29

### Added

- **OpenTelemetry Support**: Full OTLP (OpenTelemetry Protocol) integration
  - `POST /v1/otlp/logs` endpoint for log ingestion (protobuf + JSON)
  - `POST /v1/otlp/traces` endpoint for trace ingestion
  - Automatic trace_id and span_id extraction
  - Resource attributes mapping to metadata
  - Severity number to log level conversion

- **Distributed Tracing**
  - Traces API with full CRUD operations
  - Span timeline visualization (Gantt chart)
  - Trace-to-logs correlation (click span to see related logs)
  - Service dependencies graph visualization
  - Keyboard accessibility for span selection

- **Testing Infrastructure**
  - 563+ backend tests with 71% coverage
  - 60 E2E tests with Playwright
  - Test factories for spans and traces
  - Load testing scripts with k6

### Changed

- Optimized OTLP ingestion performance for high-throughput scenarios
- Enhanced span selection UX with keyboard navigation
- Optimized service dependencies query performance

### Fixed

- Frontend UX issues during OTLP data display
- Trace_id handling now accepts any string format

## [0.1.0] - 2025-11-01

### Added

- Initial public alpha release
- Multi-organization architecture with data isolation
- High-performance batch log ingestion API
- Real-time log streaming via Server-Sent Events (SSE)
- Advanced search and filtering (service, level, time, full-text, trace_id)
- TimescaleDB compression and automatic retention policies
- Dashboard with organization-wide statistics
- Alert system with threshold-based rules
- Email and webhook notifications
- Sigma detection engine for security rules
- Official SDKs: Node.js, Python, PHP, Kotlin
- Docker Compose deployment support
