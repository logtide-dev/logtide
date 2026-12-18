import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { sql } from 'kysely';
import { ClickHouseEngine, MongoDBEngine, Reservoir, type StorageConfig } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { organizationsRoutes } from '../../../modules/organizations/routes.js';
import { adminRoutes } from '../../../modules/admin/routes.js';
import { adminService } from '../../../modules/admin/service.js';
import { OrganizationsService } from '../../../modules/organizations/service.js';
import { hardDeleteProject, purgeDeletedOrganizations, purgeOrganization } from '../../../modules/organizations/purge.js';
import { apiKeysService } from '../../../modules/api-keys/service.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { MonitorService } from '../../../modules/monitoring/service.js';
import { createExtensionOrgs } from '../../../extensions/members.js';
import { QuotaEvaluator } from '../../../capabilities/quota-evaluator.js';
import {
    createTestApiKey,
    createTestOrganization,
    createTestProject,
    createTestSigmaRule,
    createTestUser,
} from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

const orgService = new OrganizationsService();
const monitorService = new MonitorService(db);
const SOON = () => new Date(Date.now() + 60_000);
const DAY = 24 * 60 * 60 * 1000;
const uid = () => crypto.randomUUID();

interface Seeded {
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
async function seedOrganization(label: string, opts: { telemetry?: boolean } = {}): Promise<Seeded> {
    // Off for the other engines: their logs, spans and metrics are not PostgreSQL rows.
    const telemetry = opts.telemetry ?? true;
    const owner = await createTestUser({ email: `${label}-${uid()}@example.com` });
    const org = await createTestOrganization({ name: `Org ${label}`, slug: `org-${label}-${uid().slice(0, 8)}`, ownerId: owner.id });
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
async function compressAndMaterialize(): Promise<void> {
    for (const table of ['logs', 'spans', 'metrics', 'metric_exemplars', 'detection_events', 'log_identifiers', 'alert_history', 'monitor_results', 'audit_log']) {
        await sql`SELECT compress_chunk(c, if_not_compressed => true) FROM show_chunks(${table}::regclass, older_than => now() - interval '1 day') c`.execute(db);
    }
    for (const view of ['logs_hourly_stats', 'logs_daily_stats', 'spans_hourly_stats', 'metrics_hourly_stats', 'detection_events_hourly_stats', 'monitor_uptime_daily']) {
        await sql`CALL refresh_continuous_aggregate(${view}::regclass, NULL, NULL)`.execute(db);
    }
}

async function count(query: ReturnType<typeof sql<{ n: number }>>): Promise<number> {
    const { rows } = await query.execute(db);
    return Number(rows[0]?.n ?? 0);
}

/** Every row of the organization, per table (the deletion's own audit entries aside). */
async function rowsOf(s: Seeded): Promise<Record<string, number>> {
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

function expectAllZero(rows: Record<string, number>) {
    expect(Object.fromEntries(Object.entries(rows).filter(([, n]) => n !== 0))).toEqual({});
}

function expectAllPresent(rows: Record<string, number>) {
    expect(Object.entries(rows).filter(([, n]) => n === 0).map(([t]) => t)).toEqual([]);
}

/** The organization cannot be reached through any API. */
async function expectGoneEverywhere(app: FastifyInstance, s: Seeded, sessionToken: string) {
    const auth = { authorization: `Bearer ${sessionToken}` };
    expect((await app.inject({ method: 'GET', url: `/api/v1/organizations/${s.org.id}`, headers: auth })).statusCode).toBe(404);
    const list = await app.inject({ method: 'GET', url: '/api/v1/organizations', headers: auth });
    expect(list.statusCode).toBe(200);
    expect(JSON.stringify(list.json())).not.toContain(s.org.id);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/organizations/${s.org.id}`, headers: auth })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/v1/organizations/${s.org.id}`, headers: auth, payload: { name: 'back' } })).statusCode).toBeGreaterThanOrEqual(400);

    expect(await apiKeysService.verifyApiKey(s.apiKey)).toBeNull();
    expect(await accessTokensService.verify(s.accessToken)).toBeNull();
    expect(await orgService.getUserOrganizations(s.owner.id)).toEqual([]);
    expect(await orgService.countOwnedOrganizations(s.owner.id)).toBe(0);
    expect(await monitorService.getProjectByOrgAndSlug(s.org.slug, s.projects[0].slug)).toBeNull();

    const ext = createExtensionOrgs('orgdel-test');
    expect(await ext.get(s.org.id)).toBeNull();
    expect(await ext.getMany([s.org.id])).toEqual([]);
    expect(await ext.getBySlug(s.org.slug)).toBeNull();
    expect((await ext.listInactive({ before: SOON(), limit: 500 })).map((o) => o.id)).not.toContain(s.org.id);

    const admin = await adminService.getOrganizations(1, 100);
    expect(admin.organizations.map((o: { id: string }) => o.id)).not.toContain(s.org.id);
    await expect(adminService.getOrganizationDetails(s.org.id)).rejects.toThrow('Organization not found');
    const adminProjects = await adminService.getProjects(1, 100, undefined, { deleted: 'include' });
    expect(adminProjects.projects.map((p: { id: string }) => p.id)).not.toEqual(expect.arrayContaining([s.projects[0].id]));

    expect(await count(sql`SELECT count(*)::int AS n FROM organization_members WHERE organization_id = ${s.org.id}`)).toBe(0);
    expect(await count(sql`SELECT count(*)::int AS n FROM organization_invitations WHERE organization_id = ${s.org.id}`)).toBe(0);
    expect(await count(sql`SELECT count(*)::int AS n FROM alert_rules WHERE organization_id = ${s.org.id} AND enabled`)).toBe(0);
    expect(await count(sql`SELECT count(*)::int AS n FROM monitors WHERE organization_id = ${s.org.id} AND enabled`)).toBe(0);
    expect(await count(sql`SELECT count(*)::int AS n FROM projects WHERE organization_id = ${s.org.id} AND deleted_at IS NULL`)).toBe(0);
}

describe('organization delete (TimescaleDB)', () => {
    let app: FastifyInstance;

    beforeAll(async () => {
        app = Fastify();
        await app.register(organizationsRoutes, { prefix: '/api/v1/organizations' });
        await app.register(adminRoutes, { prefix: '/api/v1/admin' });
        await app.ready();
    });

    afterAll(async () => {
        await app.close();
    });

    it('owner delete succeeds with stored data, is gone at once, and the purge removes everything of it only', async () => {
        const target = await seedOrganization('target');
        const other = await seedOrganization('other');
        await compressAndMaterialize();
        const compressed = await count(sql`SELECT count(*)::int AS n FROM timescaledb_information.chunks WHERE hypertable_name IN ('logs', 'spans', 'metrics') AND is_compressed`);
        expect(compressed).toBeGreaterThan(0);
        expectAllPresent(await rowsOf(target));
        const otherBefore = await rowsOf(other);
        expectAllPresent(otherBefore);

        const session = await createTestSession(target.owner.id);
        const started = Date.now();
        const res = await app.inject({
            method: 'DELETE',
            url: `/api/v1/organizations/${target.org.id}`,
            headers: { authorization: `Bearer ${session.token}` },
        });
        expect(res.statusCode).toBe(204);
        expect(Date.now() - started).toBeLessThan(5_000);

        await expectGoneEverywhere(app, target, session.token);

        // The name and the slug are free again at once.
        const again = await orgService.createOrganization({ userId: target.owner.id, name: target.org.name });
        const fresh = await createTestOrganization({ slug: target.org.slug });
        expect(fresh.slug).toBe(target.org.slug);
        expect(again.name).toBe(target.org.name);

        // Not yet past the purge delay: left for later.
        expect((await purgeDeletedOrganizations(new Date(Date.now() - 5 * 60_000))).purged).toEqual([]);

        const run = await purgeDeletedOrganizations(SOON());
        expect(run.failed).toEqual([]);
        expect(run.purged.map((p) => p.organizationId)).toEqual([target.org.id]);
        expect(run.purged[0].projects).toBe(2);
        expectAllZero(await rowsOf(target));
        expect(await rowsOf(other)).toEqual(otherBefore);

        const kept = await db
            .selectFrom('audit_log')
            .select('action')
            .where('organization_id', '=', target.org.id)
            .orderBy('time')
            .execute();
        expect(kept.map((r) => r.action)).toEqual(['org.deleted', 'org.purged']);

        // Nothing left to do: a second run finds nothing.
        expect(await purgeDeletedOrganizations(SOON())).toEqual({ purged: [], failed: [] });
    });

    it('instance admin delete goes the same way', async () => {
        const target = await seedOrganization('admin-target');
        const other = await seedOrganization('admin-other');
        await compressAndMaterialize();
        const otherBefore = await rowsOf(other);

        const admin = await createTestUser({ email: `admin-${uid()}@example.com` });
        await db.updateTable('users').set({ is_admin: true }).where('id', '=', admin.id).execute();
        const adminSession = await createTestSession(admin.id);
        const ownerSession = await createTestSession(target.owner.id);

        const url = `/api/v1/admin/organizations/${target.org.id}`;
        const headers = { authorization: `Bearer ${adminSession.token}` };
        expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200);
        expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(404);
        expect((await app.inject({ method: 'GET', url, headers })).statusCode).toBe(404);

        await expectGoneEverywhere(app, target, ownerSession.token);

        const run = await purgeDeletedOrganizations(SOON());
        expect(run.failed).toEqual([]);
        expectAllZero(await rowsOf(target));
        expect(await rowsOf(other)).toEqual(otherBefore);
    });

    it('a purge cut short goes on where it stopped at the next run', async () => {
        const target = await seedOrganization('restart');
        await compressAndMaterialize();
        await orgService.removeOrganization(target.org.id);

        // Dies on the second project, as a restart in the middle would.
        const { reservoir } = await import('../../../database/reservoir.js');
        let calls = 0;
        const dying = {
            purgeProject: async (projectId: string) => {
                if (++calls === 2) throw new Error('worker stopped');
                return reservoir.purgeProject(projectId);
            },
        };
        await expect(purgeOrganization(target.org.id, { reservoir: dying })).rejects.toThrow('worker stopped');

        const half = await rowsOf(target);
        expect(half.organizations).toBe(1);
        expect(half.projects).toBe(1);
        expect(half.audit_log).toBe(0);

        const run = await purgeDeletedOrganizations(SOON());
        expect(run.failed).toEqual([]);
        expect(run.purged.map((p) => p.organizationId)).toEqual([target.org.id]);
        expectAllZero(await rowsOf(target));
    });

    it('a failing organization does not hold up the others', async () => {
        const a = await seedOrganization('fail-a');
        const b = await seedOrganization('fail-b');
        await orgService.removeOrganization(a.org.id);
        await orgService.removeOrganization(b.org.id);

        const failing = { purgeProject: async () => { throw new Error('engine down'); } };
        const run = await purgeDeletedOrganizations(SOON(), { reservoir: failing });
        expect(run.purged).toEqual([]);
        expect(run.failed.map((f) => f.organizationId).sort()).toEqual([a.org.id, b.org.id].sort());

        const retry = await purgeDeletedOrganizations(SOON());
        expect(retry.purged.map((p) => p.organizationId).sort()).toEqual([a.org.id, b.org.id].sort());
    });

    it('a deleted organization counts nowhere', async () => {
        const target = await seedOrganization('counts');
        const before = await adminService.getSystemStats();
        await orgService.removeOrganization(target.org.id);
        const after = await adminService.getSystemStats();
        expect(after.organizations.total).toBe(before.organizations.total - 1);

        const evaluator = new QuotaEvaluator() as unknown as { restrictedOrgIds(): Promise<string[]> };
        await db
            .insertInto('organization_entitlements')
            .values({ organization_id: target.org.id, capability: 'ingestion.max_bytes_monthly', limit_value: 10 } as any)
            .execute();
        expect(await evaluator.restrictedOrgIds()).not.toContain(target.org.id);
    });

    it('the project purge removes what no cascade reaches, for that project only', async () => {
        const s = await seedOrganization('project');
        await compressAndMaterialize();
        const [gone, kept] = s.projects;
        await hardDeleteProject(gone.id);

        const left = (table: string, column = 'project_id') =>
            count(sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE ${sql.ref(column)} = ${gone.id}`);
        for (const table of ['logs', 'spans', 'traces', 'metrics', 'metric_exemplars', 'log_identifiers', 'detection_events', 'monitor_results', 'sourcemaps', 'logs_hourly_stats', 'logs_daily_stats', 'spans_hourly_stats', 'metrics_hourly_stats', 'monitor_uptime_daily', 'projects']) {
            expect([table, await left(table, table === 'projects' ? 'id' : 'project_id')]).toEqual([table, 0]);
        }
        expect(await count(sql`SELECT count(*)::int AS n FROM logs WHERE project_id = ${kept.id}`)).toBe(3);
        expect(await count(sql`SELECT count(*)::int AS n FROM alert_history WHERE rule_id = ANY(${s.ruleIds}::uuid[])`)).toBe(4);
    });
});

// ClickHouse and MongoDB, through the reservoir: no foreign key there, so
// before the purge an organization delete left all of this behind. Run with
// RESERVOIR_CLICKHOUSE_URL / RESERVOIR_MONGODB_URL naming a ux16_ database
// (the variables of the reservoir conformance suite); shared names are refused.

function engineConfig(engine: 'clickhouse' | 'mongodb'): StorageConfig | null {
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
async function clickHouseRows(config: StorageConfig, projectIds: string[]): Promise<Record<string, number>> {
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

async function eventually<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 60_000): Promise<T> {
    const until = Date.now() + ms;
    let value = await read();
    while (!done(value) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 500));
        value = await read();
    }
    return value;
}

for (const engine of ['clickhouse', 'mongodb'] as const) {
    const config = engineConfig(engine);
    describe.skipIf(!config)(`organization delete (${engine}, through the reservoir)`, () => {
        let res: Reservoir;
        const from = new Date(Date.now() - 10 * DAY);
        const to = new Date(Date.now() + DAY);

        beforeAll(async () => {
            // From the engine: the factory wants a user, a local MongoDB has none.
            res = Reservoir.fromEngine(
                engine === 'clickhouse' ? new ClickHouseEngine(config!, { autoRepartition: false }) : new MongoDBEngine(config!),
            );
            await res.initialize();
        }, 120_000);

        afterAll(async () => {
            await res?.close();
        });

        async function seedEngine(projectIds: string[], organizationId: string) {
            const times = [new Date(Date.now() - 3 * DAY), new Date()];
            for (const projectId of projectIds) {
                await res.ingest(times.map((time) => ({ time, organizationId, projectId, service: 'api', level: 'error' as const, message: 'm' })));
                await res.ingestSpans(times.map((time) => ({
                    time, spanId: uid().slice(0, 16), traceId: uid().replace(/-/g, ''), organizationId, projectId,
                    serviceName: 'api', operationName: 'GET /', startTime: time, endTime: time, durationMs: 5,
                })));
                await res.ingestMetrics(times.map((time) => ({
                    time, organizationId, projectId, metricName: 'http.requests', metricType: 'sum' as const, value: 1, serviceName: 'api',
                    exemplars: [{ exemplarValue: 1 }],
                })));
            }
        }

        async function engineRows(projectIds: string[]) {
            const logs = (await res.count({ projectId: projectIds, from, to })).count;
            const spans = (await res.querySpans({ projectId: projectIds, from, to, limit: 100 } as any)).spans.length;
            const traces = (await res.queryTraces({ projectId: projectIds, from, to, limit: 100 } as any)).traces.length;
            const metrics = (await res.queryMetrics({ projectId: projectIds, from, to, limit: 100 })).metrics.length;
            const extra = engine === 'clickhouse' ? await clickHouseRows(config!, projectIds) : {};
            return { logs, spans, traces, metrics, ...extra };
        }

        it('purges the logs, spans, traces, metrics and exemplars of the organization only', async () => {
            const target = await seedOrganization(`${engine}-t`, { telemetry: false });
            const other = await seedOrganization(`${engine}-o`, { telemetry: false });
            const t = target.projects.map((p) => p.id);
            const o = other.projects.map((p) => p.id);
            await seedEngine(t, target.org.id);
            await seedEngine(o, other.org.id);

            const before = await eventually(() => engineRows(t), (r) => r.logs === 4 && r.spans === 4 && r.metrics === 4);
            expect({ logs: before.logs, spans: before.spans, metrics: before.metrics }).toEqual({ logs: 4, spans: 4, metrics: 4 });
            if (engine === 'clickhouse') {
                const ch = before as Record<string, number>;
                expect(ch.metrics_hourly_rollup).toBeGreaterThan(0);
                expect(ch.metrics_daily_rollup).toBeGreaterThan(0);
                expect(ch.metric_exemplars).toBe(4);
            }
            const otherBefore = await engineRows(o);

            await orgService.removeOrganization(target.org.id);
            const result = await purgeOrganization(target.org.id, { reservoir: res });
            expect(result?.projects).toBe(2);

            // ClickHouse deletes are mutations, applied in the background.
            const after = await eventually(() => engineRows(t), (r) => Object.values(r).every((n) => n === 0));
            expect(Object.fromEntries(Object.entries(after).filter(([, n]) => n !== 0))).toEqual({});
            expect(await engineRows(o)).toEqual(otherBefore);
            expectAllZero(await rowsOf(target));
        }, 180_000);
    });
}
