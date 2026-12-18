import crypto from 'crypto';
import { expect } from 'vitest';
import { sql } from 'kysely';
import { ClickHouseEngine, MongoDBEngine, Reservoir, type StorageConfig } from '@logtide/reservoir';
import { db } from '../../database/index.js';
import { accessTokensService } from '../../modules/access-tokens/service.js';
import { purgeDeletedOrganizations, type PurgeDeps } from '../../modules/organizations/purge.js';
import {
    createTestApiKey,
    createTestOrganization,
    createTestProject,
    createTestSigmaRule,
    createTestUser,
} from './factories.js';

/**
 * Data of an organization on every table and engine, for the organization
 * and account delete tests: seeds it, counts it, and reaches ClickHouse and
 * MongoDB through the reservoir.
 */
export const SOON = () => new Date(Date.now() + 60_000);
export const DAY = 24 * 60 * 60 * 1000;
export const uid = () => crypto.randomUUID();

/** Organizations seeded by this test file: the purge runs of a file touch only those (files run side by side). */
const mine: string[] = [];

/** The worker's purge run, limited to the organizations this file seeded. */
export function purgeMine(deletedBefore: Date, deps: PurgeDeps = {}) {
    return purgeDeletedOrganizations(deletedBefore, { ...deps, only: [...mine] });
}

export interface Seeded {
    owner: Awaited<ReturnType<typeof createTestUser>>;
    org: { id: string; name: string; slug: string };
    projects: Array<{ id: string; slug: string }>;
    apiKey: string;
    accessToken: string;
    ruleIds: string[];
    monitorIds: string[];
}

/**
 * An organization with two projects holding logs, spans, traces, metrics,
 * exemplars, detections, identifiers, alert history, monitor results, source
 * maps, audit entries, metering events and webhook deliveries, part of them in
 * compressed chunks (three days old).
 */
export async function seedOrganization(label: string, opts: { telemetry?: boolean } = {}): Promise<Seeded> {
    // Off for the other engines: their logs, spans and metrics are not PostgreSQL rows.
    const telemetry = opts.telemetry ?? true;
    const owner = await createTestUser({ email: `${label}-${uid()}@example.com` });
    const org = await createTestOrganization({ name: `Org ${label}`, slug: `org-${label}-${uid().slice(0, 8)}`, ownerId: owner.id });
    mine.push(org.id);
    const old = new Date(Date.now() - 3 * DAY);
    const now = new Date();
    const projects: Array<{ id: string; slug: string }> = [];
    const ruleIds: string[] = [];
    const monitorIds: string[] = [];
    const sigma = await createTestSigmaRule({ organizationId: org.id });

    const orgRule = await db
        .insertInto('alert_rules')
        .values({ organization_id: org.id, project_id: null, name: 'org rule', enabled: true, level: ['error'], threshold: 1, time_window: 5 } as any)
        .returning('id')
        .executeTakeFirstOrThrow();
    ruleIds.push(orgRule.id);

    for (const n of [1, 2]) {
        const project = await createTestProject({ organizationId: org.id, userId: owner.id, name: `${label} p${n}` });
        const slug = project.slug;
        projects.push({ id: project.id, slug });
        await db.updateTable('projects').set({ status_page_visibility: 'public' }).where('id', '=', project.id).execute();

        const logIds: string[] = [];
        for (const time of [old, old, now]) {
            if (!telemetry) {
                logIds.push(uid());
                continue;
            }
            const log = await db
                .insertInto('logs')
                .values({ project_id: project.id, service: 'api', level: 'error', message: `${label} log`, time })
                .returning('id')
                .executeTakeFirstOrThrow();
            logIds.push(log.id);
        }
        for (const time of telemetry ? [old, now] : []) {
            const traceId = uid().replace(/-/g, '');
            await sql`
                INSERT INTO spans (time, span_id, trace_id, organization_id, project_id, service_name, operation_name, start_time, end_time, duration_ms)
                VALUES (${time}, ${uid().slice(0, 16)}, ${traceId}, ${org.id}, ${project.id}, 'api', 'GET /', ${time}, ${time}, 5)
            `.execute(db);
            await sql`
                INSERT INTO traces (trace_id, organization_id, project_id, service_name, start_time, end_time, duration_ms)
                VALUES (${traceId}, ${org.id}, ${project.id}, 'api', ${time}, ${time}, 5)
            `.execute(db);
        }
        for (const time of telemetry ? [old, now] : []) {
            const metric = await sql<{ id: string }>`
                INSERT INTO metrics (time, organization_id, project_id, metric_name, metric_type, value, service_name)
                VALUES (${time}, ${org.id}, ${project.id}, 'http.requests', 'sum', 1, 'api') RETURNING id
            `.execute(db);
            await sql`
                INSERT INTO metric_exemplars (time, metric_id, organization_id, project_id, exemplar_value)
                VALUES (${time}, ${metric.rows[0].id}, ${org.id}, ${project.id}, 1)
            `.execute(db);
        }
        await sql`
            INSERT INTO log_identifiers (log_time, log_id, project_id, organization_id, identifier_type, identifier_value, source_field)
            VALUES (${old}, ${logIds[0]}, ${project.id}, ${org.id}, 'ip', '10.0.0.1', 'message')
        `.execute(db);
        await sql`
            INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title, service, log_level, log_message)
            VALUES (${old}, ${org.id}, ${project.id}, ${sigma.id}, ${logIds[0]}, 'high', 'rule', 'api', 'error', 'm')
        `.execute(db);
        const rule = await db
            .insertInto('alert_rules')
            .values({ organization_id: org.id, project_id: project.id, name: 'rule', enabled: true, level: ['error'], threshold: 1, time_window: 5 } as any)
            .returning('id')
            .executeTakeFirstOrThrow();
        ruleIds.push(rule.id);
        const monitor = await db
            .insertInto('monitors')
            .values({ organization_id: org.id, project_id: project.id, name: 'm', type: 'heartbeat', enabled: true } as any)
            .returning('id')
            .executeTakeFirstOrThrow();
        monitorIds.push(monitor.id);
        await sql`
            INSERT INTO monitor_results (time, monitor_id, organization_id, project_id, status)
            VALUES (${old}, ${monitor.id}, ${org.id}, ${project.id}, 'up')
        `.execute(db);
        await sql`
            INSERT INTO metric_sources (project_id, host_name, service_name, metric_name, first_seen_at, last_seen_at)
            VALUES (${project.id}, 'host-1', 'api', 'http.requests', ${old}, ${now})
        `.execute(db);
        await sql`
            INSERT INTO sourcemaps (project_id, organization_id, release, file_name, file_size, storage_path)
            VALUES (${project.id}, ${org.id}, '1.0.0', 'app.js.map', 10, ${`/nonexistent/${project.id}/app.js.map`})
        `.execute(db);
    }
    for (const id of ruleIds) {
        await sql`INSERT INTO alert_history (time, rule_id, log_count) VALUES (${old}, ${id}, 3), (${now}, ${id}, 1)`.execute(db);
    }
    for (const time of [old, now]) {
        await sql`
            INSERT INTO audit_log (time, organization_id, action, category)
            VALUES (${time}, ${org.id}, 'project.created', 'config_change')
        `.execute(db);
    }
    await sql`INSERT INTO metering_events (time, organization_id, project_id, type, quantity) VALUES (${now}, ${org.id}, ${projects[0].id}, 'logs.ingested', 3)`.execute(db);
    await sql`INSERT INTO webhook_deliveries (organization_id, event_type, event_id, url) VALUES (${org.id}, 'alert', ${uid()}, 'https://example.com/hook')`.execute(db);
    await db
        .insertInto('organization_invitations')
        .values({ organization_id: org.id, email: `invitee-${uid()}@example.com`, token: uid(), invited_by: owner.id, expires_at: new Date(Date.now() + DAY), role: 'member' } as any)
        .execute();

    const key = await createTestApiKey({ projectId: projects[0].id });
    const token = await accessTokensService.create({
        ownerType: 'organization',
        organizationId: org.id,
        userId: null,
        createdBy: owner.id,
        name: 'ci',
        scopes: ['logs'],
        allProjects: true,
        projectIds: [],
        expiresAt: null,
    });

    return { owner, org: { id: org.id, name: org.name, slug: org.slug }, projects, apiKey: key.plainKey, accessToken: token.token, ruleIds, monitorIds };
}

/** Compresses every chunk older than a day and materializes the stats. */
export async function compressAndMaterialize(): Promise<void> {
    for (const table of ['logs', 'spans', 'metrics', 'metric_exemplars', 'detection_events', 'log_identifiers', 'alert_history', 'monitor_results', 'audit_log']) {
        await sql`SELECT compress_chunk(c, if_not_compressed => true) FROM show_chunks(${table}::regclass, older_than => now() - interval '1 day') c`.execute(db);
    }
    for (const view of ['logs_hourly_stats', 'logs_daily_stats', 'spans_hourly_stats', 'metrics_hourly_stats', 'detection_events_hourly_stats', 'monitor_uptime_daily']) {
        // Up to a day ago only: the old rows get materialized, and the watermark
        // never moves past now (with rows of 2150 and no end it would, and the
        // aggregates would stop showing new data to every other test).
        await sql`CALL refresh_continuous_aggregate(${view}::regclass, NULL, now() - interval '1 day')`.execute(db);
    }
}

export async function count(query: ReturnType<typeof sql<{ n: number }>>): Promise<number> {
    const { rows } = await query.execute(db);
    return Number(rows[0]?.n ?? 0);
}

/** Every row of the organization, per table (the deletion's own audit entries aside). */
export async function rowsOf(s: Seeded): Promise<Record<string, number>> {
    const p = s.projects.map((x) => x.id);
    const o = s.org.id;
    return {
        logs: await count(sql`SELECT count(*)::int AS n FROM logs WHERE project_id = ANY(${p}::uuid[])`),
        spans: await count(sql`SELECT count(*)::int AS n FROM spans WHERE project_id = ANY(${p}::uuid[])`),
        traces: await count(sql`SELECT count(*)::int AS n FROM traces WHERE project_id = ANY(${p}::uuid[])`),
        metrics: await count(sql`SELECT count(*)::int AS n FROM metrics WHERE project_id = ANY(${p}::uuid[])`),
        metric_exemplars: await count(sql`SELECT count(*)::int AS n FROM metric_exemplars WHERE project_id = ANY(${p}::uuid[])`),
        log_identifiers: await count(sql`SELECT count(*)::int AS n FROM log_identifiers WHERE project_id = ANY(${p}::uuid[])`),
        detection_events: await count(sql`SELECT count(*)::int AS n FROM detection_events WHERE organization_id = ${o}`),
        alert_history: await count(sql`SELECT count(*)::int AS n FROM alert_history WHERE rule_id = ANY(${s.ruleIds}::uuid[])`),
        monitor_results: await count(sql`SELECT count(*)::int AS n FROM monitor_results WHERE monitor_id = ANY(${s.monitorIds}::uuid[])`),
        audit_log: await count(sql`SELECT count(*)::int AS n FROM audit_log WHERE organization_id = ${o} AND action NOT IN ('org.deleted', 'org.purged')`),
        metering_events: await count(sql`SELECT count(*)::int AS n FROM metering_events WHERE organization_id = ${o}`),
        webhook_deliveries: await count(sql`SELECT count(*)::int AS n FROM webhook_deliveries WHERE organization_id = ${o}`),
        sourcemaps: await count(sql`SELECT count(*)::int AS n FROM sourcemaps WHERE project_id = ANY(${p}::uuid[])`),
        metric_sources: await count(sql`SELECT count(*)::int AS n FROM metric_sources WHERE project_id = ANY(${p}::uuid[])`),
        logs_hourly_stats: await count(sql`SELECT count(*)::int AS n FROM logs_hourly_stats WHERE project_id = ANY(${p}::uuid[])`),
        logs_daily_stats: await count(sql`SELECT count(*)::int AS n FROM logs_daily_stats WHERE project_id = ANY(${p}::uuid[])`),
        spans_hourly_stats: await count(sql`SELECT count(*)::int AS n FROM spans_hourly_stats WHERE project_id = ANY(${p}::uuid[])`),
        metrics_hourly_stats: await count(sql`SELECT count(*)::int AS n FROM metrics_hourly_stats WHERE project_id = ANY(${p}::uuid[])`),
        detection_events_hourly_stats: await count(sql`SELECT count(*)::int AS n FROM detection_events_hourly_stats WHERE organization_id = ${o}`),
        monitor_uptime_daily: await count(sql`SELECT count(*)::int AS n FROM monitor_uptime_daily WHERE organization_id = ${o}`),
        alert_rules: await count(sql`SELECT count(*)::int AS n FROM alert_rules WHERE organization_id = ${o}`),
        projects: await count(sql`SELECT count(*)::int AS n FROM projects WHERE organization_id = ${o}`),
        organizations: await count(sql`SELECT count(*)::int AS n FROM organizations WHERE id = ${o}`),
    };
}

export function expectAllZero(rows: Record<string, number>) {
    expect(Object.fromEntries(Object.entries(rows).filter(([, n]) => n !== 0))).toEqual({});
}

export function expectAllPresent(rows: Record<string, number>) {
    expect(Object.entries(rows).filter(([, n]) => n === 0).map(([t]) => t)).toEqual([]);
}


// ClickHouse and MongoDB, through the reservoir: no foreign key there, so
// before the purge an organization delete left all of this behind. Run with
// RESERVOIR_CLICKHOUSE_URL / RESERVOIR_MONGODB_URL naming a ux16_ database
// (the variables of the reservoir conformance suite); shared names are refused.

export function engineConfig(engine: 'clickhouse' | 'mongodb'): StorageConfig | null {
    const raw = process.env[engine === 'clickhouse' ? 'RESERVOIR_CLICKHOUSE_URL' : 'RESERVOIR_MONGODB_URL'];
    if (!raw) return null;
    const url = new URL(raw);
    const database = url.pathname.replace(/^\//, '');
    if (!/^ux16_[a-z0-9_]+$/.test(database)) throw new Error(`refusing to use the ${engine} database "${database}"`);
    return {
        host: url.hostname,
        port: Number(url.port) || (engine === 'clickhouse' ? 8123 : 27017),
        database,
        username: decodeURIComponent(url.username) || (engine === 'clickhouse' ? 'default' : ''),
        password: decodeURIComponent(url.password),
    };
}

/** Rows of every ClickHouse table that holds project data (rollups and hourly trace tables too). */
export async function clickHouseRows(config: StorageConfig, projectIds: string[]): Promise<Record<string, number>> {
    const base = `http://${config.host}:${config.port}/?database=${config.database}&user=${config.username}&password=${encodeURIComponent(config.password)}`;
    const tables = (await (await fetch(`${base}&query=${encodeURIComponent(
        "SELECT name FROM system.tables WHERE database = currentDatabase() AND engine LIKE '%MergeTree' AND name IN (SELECT table FROM system.columns WHERE database = currentDatabase() AND name = 'project_id') FORMAT TSV",
    )}`)).text()).split('\n').filter(Boolean);
    const list = projectIds.map((p) => `'${p}'`).join(',');
    const rows: Record<string, number> = {};
    for (const table of tables) {
        const res = await fetch(`${base}&query=${encodeURIComponent(`SELECT count() FROM ${table} WHERE project_id IN (${list}) SETTINGS mutations_sync = 0`)}`);
        rows[table] = Number((await res.text()).trim());
    }
    return rows;
}

export async function eventually<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 60_000): Promise<T> {
    const until = Date.now() + ms;
    let value = await read();
    while (!done(value) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 500));
        value = await read();
    }
    return value;
}


/** A reservoir on the engine of `config` (from the engine: the factory wants a user, a local MongoDB has none). */
export async function engineReservoir(engine: 'clickhouse' | 'mongodb', config: StorageConfig): Promise<Reservoir> {
    const res = Reservoir.fromEngine(
        engine === 'clickhouse' ? new ClickHouseEngine(config, { autoRepartition: false }) : new MongoDBEngine(config),
    );
    await res.initialize();
    return res;
}

/** Times ingestion accepts and a purge bounded in time misses: a zero time, before 1970, after 2100. */
export const ODD_TIMES = [new Date('0001-01-01T00:00:00Z'), new Date('1960-06-01T00:00:00Z'), new Date('2150-01-01T00:00:00Z')];

/**
 * Per project and time: a log, a span with its trace summary, a metric with
 * an exemplar. By default two times, one of them three days old.
 */
export async function seedEngine(
    res: Reservoir,
    projectIds: string[],
    organizationId: string,
    times: Date[] = [new Date(Date.now() - 3 * DAY), new Date()],
) {
    for (const projectId of projectIds) {
        await res.ingest(times.map((time) => ({ time, organizationId, projectId, service: 'api', level: 'error' as const, message: 'm' })));
        const spans = times.map((time) => ({
            time, spanId: uid().slice(0, 16), traceId: uid().replace(/-/g, ''), organizationId, projectId,
            serviceName: 'api', operationName: 'GET /', startTime: time, endTime: time, durationMs: 5,
        }));
        await res.ingestSpans(spans);
        await res.upsertTraces(spans.map((s) => ({
            traceId: s.traceId, organizationId, projectId, serviceName: 'api', rootServiceName: 'api', rootOperationName: 'GET /',
            startTime: s.startTime, endTime: s.endTime, durationMs: 5, spanCount: 1, error: false,
        })));
        await res.ingestMetrics(times.map((time) => ({
            time, organizationId, projectId, metricName: 'http.requests', metricType: 'sum' as const, value: 1, serviceName: 'api',
            exemplars: [{ exemplarValue: 1 }],
        })));
    }
}

/** What the engine holds for the projects (on ClickHouse every table with a project_id too). */
export async function engineRows(
    res: Reservoir,
    engine: 'clickhouse' | 'mongodb',
    config: StorageConfig,
    projectIds: string[],
    opts: { anyTime?: boolean } = {},
) {
    // anyTime: rows of years 1 to 9999 (ClickHouse reads stop at 1970; its table counts below do not).
    const from = opts.anyTime ? new Date('0001-01-01T00:00:00Z') : new Date(Date.now() - 10 * DAY);
    const to = opts.anyTime ? new Date('9999-12-31T00:00:00Z') : new Date(Date.now() + DAY);
    const logs = (await res.count({ projectId: projectIds, from, to })).count;
    const spans = (await res.querySpans({ projectId: projectIds, from, to, limit: 100 } as any)).spans.length;
    const traces = (await res.queryTraces({ projectId: projectIds, from, to, limit: 100 } as any)).traces.length;
    const metrics = (await res.queryMetrics({ projectId: projectIds, from, to, limit: 100 })).metrics.length;
    const extra: Record<string, number> = engine === 'clickhouse' ? await clickHouseRows(config, projectIds) : {};
    return { logs, spans, traces, metrics, ...extra };
}

/** Rows of the span and trace totals (and their pending changes) of the projects. */
export async function totalsOf(projectIds: string[]): Promise<Record<string, number>> {
    const rows: Record<string, number> = {};
    for (const table of ['span_totals', 'span_totals_volume', 'span_totals_changes', 'trace_totals', 'trace_totals_changes']) {
        rows[table] = await count(sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE project_id = ANY(${projectIds}::uuid[])`);
    }
    return rows;
}

/** Runs the totals refresher of the worker until it has nothing left (bounded). */
export async function refreshTotals(res: { refreshSpanTotals(): Promise<boolean> }): Promise<void> {
    for (let i = 0; i < 200; i++) if (await res.refreshSpanTotals()) return;
}

/**
 * The rows of another organization to compare before and after a purge,
 * without the queues the trace summaries by hour of ClickHouse keep and empty
 * on their own in the background: traces_hourly_touched (hours to count
 * again) and traces_hourly_new (arrivals not yet sorted into hours).
 */
const BOOKKEEPING = new Set(['traces_hourly_touched', 'traces_hourly_new']);

export function withoutBookkeeping(rows: Record<string, number>): Record<string, number> {
    return Object.fromEntries(Object.entries(rows).filter(([table]) => !BOOKKEEPING.has(table)));
}
