<div align="center">
  <br />
  <img src="docs/images/logo.png" alt="🛡️ LogTide" width="auto" height="120" />
  <p>
    <strong>Modern Observability & SIEM. Open Source. Multi-Engine.</strong>
  </p>

  <p>
    <a href="https://logtide.dev"><strong>☁️ Try Cloud</strong></a> •
    <a href="#self-hosting">Self-Host</a> •
    <a href="#sdks--integrations">SDKs</a> •
    <a href="https://logtide.dev/docs">Docs</a>
  </p>

  <a href="https://github.com/logtide-dev/logtide/actions/workflows/ci.yml"><img src="https://github.com/logtide-dev/logtide/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://codecov.io/gh/logtide-dev/logtide"><img src="https://codecov.io/gh/logtide-dev/logtide/branch/main/graph/badge.svg" alt="Coverage"></a>
  <a href="https://hub.docker.com/r/logtide/backend"><img src="https://img.shields.io/docker/v/logtide/backend?label=docker&logo=docker" alt="Docker"></a>
  <a href="https://artifacthub.io/packages/helm/logtide/logtide"><img src="https://img.shields.io/endpoint?url=https://artifacthub.io/badge/repository/logtide" alt="Artifact Hub"></a>
  <img src="https://img.shields.io/badge/version-1.10.1-blue.svg" alt="Version">
  <img src="https://img.shields.io/badge/license-AGPLv3-blue.svg" alt="License">
  <img src="https://img.shields.io/badge/status-stable-success.svg" alt="Status">
</div>

<br />

> **🌊 LogTide 1.10.1:** unified **Logs, Traces & Metrics** with a built-in **SIEM**, multi-engine storage (TimescaleDB / ClickHouse / MongoDB), uptime monitoring, hardware health, parsing pipelines, and custom dashboards.

---

## 👋 What is LogTide?

LogTide is an open-source, high-performance observability platform and SIEM. It provides a unified view of **Logs, Traces, and Metrics** with built-in security detection.
Designed for teams that need **GDPR compliance**, **full data ownership**, and **sub-100ms query performance** without the overhead of ElasticSearch.

### Why LogTide?
* 🔌 **Multi-Engine:** Choose your storage - **TimescaleDB** (standard), **ClickHouse** (massive scale), or **MongoDB** (flexibility).
* 🌐 **Full-Stack Observability:** Monitor everything from backend services to browser **Web Vitals** and user sessions.
* 🛡️ **Security-First:** Native **Sigma Rules** engine for real-time threat detection and incident management.
* 🇪🇺 **GDPR Ready:** Keep data on your own infrastructure. Built-in **PII Masking** and **Audit Logs**.
* ⚡ **Lightweight:** Low RAM footprint. 5-minute setup with Docker.

---

## 📸 Screenshots

### Logs Explorer
![LogTide Logs](docs/images/logs.png)

### Hosts and services
![LogTide Metrics](docs/images/metrics.png)

### Distributed Tracing
![LogTide Traces](docs/images/traces.png)

![LogTide Trace](docs/images/trace.png)

### AI conversations
![LogTide AI conversations](docs/images/conversations.png)

### Error Groups
![LogTide Errors](docs/images/errors.png)

### SIEM Dashboard
![LogTide Security](docs/images/security.png)

### Incidents inbox
![LogTide Incidents](docs/images/incidents.png)

### Uptime and status pages
![LogTide Uptime](docs/images/uptime.png)

### Hardware health
![LogTide Hardware](docs/images/hardware.png)

![LogTide Hardware host](docs/images/hardware-host.png)

---

## 🚀 Quick Start

### Option A: Self-Hosted (Docker) - Recommended
Total control over your data. Uses pre-built images from Docker Hub.

1.  **Download configuration**
    ```bash
    mkdir logtide && cd logtide
    curl -O https://raw.githubusercontent.com/logtide-dev/logtide/main/docker/docker-compose.yml
    curl -O https://raw.githubusercontent.com/logtide-dev/logtide/main/docker/.env.example
    mv .env.example .env
    ```

2.  **Start the stack**
    ```bash
    docker compose up -d
    ```

3.  **Access LogTide**
    * **Frontend:** `http://localhost:3000`
    * **API:** `http://localhost:8080`

> **Note:** The default `docker compose up` starts **5 services**: PostgreSQL (TimescaleDB), Redis, backend, worker, and frontend. ClickHouse, MongoDB, and Fluent Bit are opt-in via [Docker profiles](#optional-profiles) and won't run unless explicitly enabled.

#### Lightweight Setup (3 containers)

For low-resource environments like a Raspberry Pi or a homelab, use the simplified compose that removes Redis entirely:

```bash
mkdir logtide && cd logtide
curl -O https://raw.githubusercontent.com/logtide-dev/logtide/main/docker/docker-compose.simple.yml
curl -O https://raw.githubusercontent.com/logtide-dev/logtide/main/docker/.env.example
mv .env.example .env
docker compose -f docker-compose.simple.yml up -d
```

This runs only **PostgreSQL + backend + frontend**. The backend automatically uses PostgreSQL-based alternatives for job queues and live tail streaming. See the [Deployment docs](https://logtide.dev/docs/deployment#simplified-deployment) for details.

#### Optional Profiles

Enable additional services with `--profile`:

```bash
# Log collection via Fluent Bit: Docker container logs + syslog listener
# on port 514 UDP/TCP for network devices (Cisco, H3C, routers, firewalls).
# Requires FLUENT_BIT_API_KEY in .env (a project write key), otherwise every
# forwarded log is rejected with 401. Without this profile no syslog listener
# runs at all.
docker compose --profile logging up -d

# System metrics (CPU, memory, disk, network)
docker compose --profile metrics up -d

# ClickHouse storage engine
docker compose --profile clickhouse up -d

# MongoDB storage engine (set MONGODB_USERNAME and MONGODB_PASSWORD in .env first)
docker compose --profile mongodb up -d

# Combine profiles
docker compose --profile logging --profile metrics up -d
```

### Option B: Cloud (Fastest & Free)
We host it for you. Perfect for testing. [**Sign up at logtide.dev**](https://logtide.dev).

---

## 🆕 What is new in 1.10

* **Pipelines before storage** on every engine, tried on your real logs before you save them.
* **Search with groups, OR and regex**, and **log patterns** that show what is new since another period.
* **OTLP over gRPC**, next to HTTP.
* **A rebuilt security section:** rules with test and production states, rules from your own git repository, incidents grouped by attacker, detectors, ATT&CK coverage and compliance evidence.
* **Issues from errors** in GitHub, Linear and Jira, the **cost of AI conversations**, and **domain expiry monitors**.
* **Telegram, Pushover, ntfy and Jira Service Management** notifications.

Coming from 1.9? Take a backup and read [Upgrade to 1.10](https://logtide.dev/docs/upgrade-1-10/) first. Everything else is in the [changelog](CHANGELOG.md).

---

## ✨ Core Features (v1.10.1)

### Monitoring, Pipelines & Dashboards
* 🩺 **Uptime Monitoring & Status Pages:** HTTP, TCP, heartbeat and domain expiry monitors with configurable thresholds, auto-created SIEM incidents on failure, scheduled maintenances, and public Uptime-Kuma-style status pages per project.
* 🖥️ **Hardware Health:** Watches disks (SMART, NVMe), ECC memory, CPU temperature and throttling, fans, power supplies and NICs on bare-metal hosts, flags trends before a part fails, and opens incidents. Data comes from the [hardware agent](https://github.com/logtide-dev/logtide-hw-agent).
* 🔧 **Log Parsing Pipelines:** Fields extracted before a log is stored, with 6 built-in parsers (nginx, apache, syslog, logfmt, Odoo, JSON), custom **grok** patterns (`%{PATTERN:field}`), and **GeoIP** enrichment from any IP field. YAML import/export.
* 📈 **Metrics:** Every host and service that sends OTLP metrics gets a status and its own page (resources, hardware, logs, traces), plus a multi-query explorer with formulas and group by, a metric catalog, and **metric alerts** on any query.
* 📊 **Custom Dashboards:** Drag-and-drop panels with 14 types (time series, top-N, log table, geo map, metrics, trace latency, detection events, monitor status, and more), dashboard variables, per-user or shared, with YAML round-trip.
* 🤖 **MCP for AI Agents:** A Model Context Protocol endpoint (`/mcp`) so agents like Claude Code and Cursor can search logs, read traces and metrics, triage incidents and manage alerts, with scoped access tokens.

### Platform
* 🚀 **Multi-Engine Reservoir:** Pluggable storage layer supporting **TimescaleDB**, **ClickHouse**, and **MongoDB**.
* 🌐 **Browser SDK:** Automatic collection of **Web Vitals** (LCP, INP, CLS), user session tracking, and click/network breadcrumbs.
* 📈 **Golden Signals:** Automated P50/P95/P99 latency, error rates, and throughput charts.
* 🔍 **Smart Search:** Words, phrases, fields, groups and **regex** in one query language, the same on every storage engine, plus **log patterns**.
* 🛡️ **SIEM & Incident Management:** Sigma rules engine, detectors, MITRE ATT&CK coverage, an optional risk score, and incidents you can work on as cases. IP reputation from [IPsum](https://github.com/stamparm/ipsum) and the [NetAPI honeypot feed](https://netapi.com/compromised-ips/) (CC BY 4.0, turn off with `NETAPI_REPUTATION_ENABLED=false`).
* 🕵️ **PII Masking:** Mask, redact or hash sensitive data (emails, credit cards, IPs) before it is stored, extracted fields included.
* 📜 **Audit Logs:** Track all user and system actions for SOC2/GDPR compliance.
* 🔗 **Event Correlation:** Trace logs across services using `trace_id`, `session_id`, or custom correlation keys.

Every feature is documented at [logtide.dev/docs](https://logtide.dev/docs/).

---

## 📦 SDKs & Integrations

Ready-to-use SDKs with auto-instrumentation and distributed tracing.

| Language | Status | Package / Link |
| :--- | :--- | :--- |
| **Browser (JS/TS)** | ✅ Ready | [`@logtide/browser`](https://github.com/logtide-dev/logtide-javascript) |
| **Node.js** | ✅ Ready | [`@logtide/sdk-node`](https://www.npmjs.com/package/@logtide/sdk-node) (Next.js, Nuxt, SvelteKit, Hono, Elysia, Express, Fastify) |
| **Python** | ✅ Ready | [`logtide-sdk`](https://pypi.org/project/logtide-sdk/) |
| **Go** | ✅ Ready | [`logtide-go`](https://github.com/logtide-dev/logtide-go) (Gin, Echo, Chi middleware) |
| **PHP** | ✅ Ready | [`logtide/logtide`](https://packagist.org/packages/logtide/logtide) ([Laravel](https://github.com/logtide-dev/logtide-laravel), [Symfony](https://github.com/logtide-dev/logtide-symfony), [Slim](https://github.com/logtide-dev/logtide-slim), [WordPress](https://github.com/logtide-dev/logtide-wordpress)) |
| **Kotlin / Java** | ✅ Ready | [`logtide-sdk-kotlin`](https://central.sonatype.com/artifact/io.github.logtide-dev/logtide-sdk-kotlin) (Ktor, Spring Boot) |
| **C# / .NET** | ✅ Ready | [`LogTide.SDK`](https://www.nuget.org/packages/LogTide.SDK) (ASP.NET Core, Serilog) |
| **Kubernetes** | ✅ Ready | [Helm chart](https://github.com/logtide-dev/logtide-helm-chart) |
| **Docker** | ✅ Ready | [Fluent Bit / Syslog Guide](#option-a-self-hosted-docker---recommended) |
| **HTTP API** | ✅ Ready | [API Reference](https://logtide.dev/docs/api) |
| **OpenTelemetry** | ✅ Ready | **Native OTLP support** over HTTP and gRPC (Logs, Traces, Metrics) |

---

## 🏗️ Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Frontend** | SvelteKit 5 (Runes) + TailwindCSS + ECharts |
| **Backend** | Fastify (Node.js) + TypeScript |
| **Storage** | TimescaleDB / ClickHouse / MongoDB |
| **Detection** | Sigma YAML Engine |

---

## 📄 License

Distributed under the **GNU AGPLv3** License. See `LICENSE` for more information.

Contributions require signing the [Contributor License Agreement](https://cla-assistant.io/logtide-dev/logtide); see `CONTRIBUTING.md`.

---

<div align="center">
  <br />
  <p>Built with ❤️ in Europe</p>
  <p>
    <a href="https://logtide.dev"><strong>Start for Free</strong></a> •
    <a href="https://github.com/logtide-dev/logtide/issues">Report a Bug</a>
  </p>
</div>
