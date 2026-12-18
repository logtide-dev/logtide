import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Reservoir } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { organizationsRoutes } from '../../../modules/organizations/routes.js';
import { adminRoutes } from '../../../modules/admin/routes.js';
import { adminService } from '../../../modules/admin/service.js';
import { OrganizationsService, markOrganizationDeleted } from '../../../modules/organizations/service.js';
import { hardDeleteProject, purgeOrganization } from '../../../modules/organizations/purge.js';
import { apiKeysService } from '../../../modules/api-keys/service.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { MonitorService } from '../../../modules/monitoring/service.js';
import { createExtensionOrgs } from '../../../extensions/members.js';
import { QuotaEvaluator } from '../../../capabilities/quota-evaluator.js';
import { createTestApiKey, createTestOrganization, createTestProject, createTestUser } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

import {
    DAY,
    SOON,
    compressAndMaterialize,
    count,
    engineConfig,
    engineReservoir,
    engineRows,
    eventually,
    expectAllPresent,
    expectAllZero,
    rowsOf,
    seedEngine,
    seedOrganization,
    uid,
    ODD_TIMES,
    withoutBookkeeping,
    refreshTotals,
    totalsOf,
    type Seeded,
    purgeMine,
} from '../../helpers/org-data.js';

const orgService = new OrganizationsService();
const monitorService = new MonitorService(db);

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
    // Still counted against the owner's limit until the purge frees it.
    expect(await orgService.countOwnedOrganizations(s.owner.id)).toBe(1);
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
        expect((await purgeMine(new Date(Date.now() - 5 * 60_000))).purged).toEqual([]);

        const run = await purgeMine(SOON());
        expect(run.failed).toEqual([]);
        expect(run.purged.map((p) => p.organizationId)).toEqual([target.org.id]);
        expect(run.purged[0].projects).toBe(2);
        expectAllZero(await rowsOf(target));
        expect(await rowsOf(other)).toEqual(otherBefore);
        // The new organization with the same name; the deleted one no longer counts.
        expect(await orgService.countOwnedOrganizations(target.owner.id)).toBe(1);

        const kept = await db
            .selectFrom('audit_log')
            .select('action')
            .where('organization_id', '=', target.org.id)
            .orderBy('time')
            .execute();
        expect(kept.map((r) => r.action)).toEqual(['org.deleted', 'org.purged']);

        // Nothing left to do: a second run finds nothing.
        expect(await purgeMine(SOON())).toEqual({ purged: [], failed: [] });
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

        const run = await purgeMine(SOON());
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

        const run = await purgeMine(SOON());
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
        const run = await purgeMine(SOON(), { reservoir: failing });
        expect(run.purged).toEqual([]);
        expect(run.failed.map((f) => f.organizationId).sort()).toEqual([a.org.id, b.org.id].sort());

        const retry = await purgeMine(SOON());
        expect(retry.purged.map((p) => p.organizationId).sort()).toEqual([a.org.id, b.org.id].sort());
    });

    it('a deleted organization counts nowhere', async () => {
        const target = await seedOrganization('counts');
        await db
            .insertInto('organization_entitlements')
            .values({ organization_id: target.org.id, capability: 'ingestion.max_bytes_monthly', limit_value: 10 } as any)
            .execute();
        const before = await adminService.getSystemStats();
        await orgService.removeOrganization(target.org.id);
        const after = await adminService.getSystemStats();
        expect(after.organizations.total).toBe(before.organizations.total - 1);

        const evaluator = new QuotaEvaluator() as unknown as { restrictedOrgIds(): Promise<string[]> };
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


describe('organization delete: rows of any time, writes to a deleted organization, slugs (TimescaleDB)', () => {
    it('the purge removes logs, spans and metrics of year 1, 1960 and 2150, also from the 30-day project purge', async () => {
        const s = await seedOrganization('odd');
        for (const project of s.projects) {
            for (const time of ODD_TIMES) {
                await sql`INSERT INTO logs (project_id, service, level, message, time) VALUES (${project.id}, 'api', 'info', 'odd', ${time.toISOString()})`.execute(db);
                await sql`
                    INSERT INTO spans (time, span_id, trace_id, organization_id, project_id, service_name, operation_name, start_time, end_time, duration_ms)
                    VALUES (${time.toISOString()}, ${uid().slice(0, 16)}, ${uid()}, ${s.org.id}, ${project.id}, 'api', 'op', ${time.toISOString()}, ${time.toISOString()}, 1)
                `.execute(db);
                await sql`
                    INSERT INTO metrics (time, organization_id, project_id, metric_name, metric_type, value, service_name)
                    VALUES (${time.toISOString()}, ${s.org.id}, ${project.id}, 'm', 'gauge', 1, 'api')
                `.execute(db);
            }
        }
        await compressAndMaterialize();

        // The 30-day project purge, on one project of an active organization.
        await hardDeleteProject(s.projects[1].id);
        expect(await count(sql`SELECT count(*)::int AS n FROM logs WHERE project_id = ${s.projects[1].id}`)).toBe(0);

        await orgService.removeOrganization(s.org.id);
        const run = await purgeMine(SOON());
        expect(run.failed).toEqual([]);
        expectAllZero(await rowsOf(s));
    });

    it('a deleted organization accepts no member, project, restore, key, token, invitation, entitlement or rule', async () => {
        const s = await seedOrganization('closed');
        const outsider = await createTestUser({ email: `outsider-${uid()}@example.com` });
        await orgService.removeOrganization(s.org.id);
        const notFound = /Organization not found/;

        await expect(createExtensionOrgs('orgdel-test').addMember(s.org.id, outsider.id, 'admin')).rejects.toThrow();
        await expect(
            db.insertInto('organization_members').values({ organization_id: s.org.id, user_id: outsider.id, role: 'admin' }).execute(),
        ).rejects.toThrow(notFound);
        await expect(createTestProject({ organizationId: s.org.id, userId: outsider.id })).rejects.toThrow(notFound);
        await expect(
            db.updateTable('projects').set({ deleted_at: null }).where('id', '=', s.projects[0].id).execute(),
        ).rejects.toThrow(notFound);
        await expect(createTestApiKey({ projectId: s.projects[0].id })).rejects.toThrow(notFound);
        await expect(
            accessTokensService.create({
                ownerType: 'organization', organizationId: s.org.id, userId: null, createdBy: outsider.id, name: 'x',
                scopes: ['logs'], allProjects: true, projectIds: [], expiresAt: null,
            }),
        ).rejects.toThrow(notFound);
        await expect(
            db.insertInto('organization_invitations')
                .values({ organization_id: s.org.id, email: `x-${uid()}@example.com`, token: uid(), invited_by: outsider.id, expires_at: SOON(), role: 'member' } as any)
                .execute(),
        ).rejects.toThrow(notFound);
        await expect(
            db.insertInto('organization_entitlements').values({ organization_id: s.org.id, capability: 'projects.max', limit_value: 5 } as any).execute(),
        ).rejects.toThrow(notFound);
        await expect(
            db.insertInto('alert_rules')
                .values({ organization_id: s.org.id, project_id: null, name: 'r', enabled: true, level: ['error'], threshold: 1, time_window: 5 } as any)
                .execute(),
        ).rejects.toThrow(notFound);

        // Nothing changed meanwhile, and the purge still goes through.
        expect(await count(sql`SELECT count(*)::int AS n FROM organization_members WHERE organization_id = ${s.org.id}`)).toBe(0);
        expect(await count(sql`SELECT count(*)::int AS n FROM projects WHERE organization_id = ${s.org.id} AND deleted_at IS NULL`)).toBe(0);
        expect((await purgeMine(SOON())).failed).toEqual([]);
    });

    it('a member added while the delete is running waits for it and is refused', async () => {
        const s = await seedOrganization('race');
        const late = await createTestUser({ email: `late-${uid()}@example.com` });
        let insert: Promise<unknown> | undefined;
        let settledEarly = false;
        await db.transaction().execute(async (trx) => {
            await markOrganizationDeleted(trx, s.org.id);
            // Another connection, as a concurrent request would use.
            insert = db.insertInto('organization_members').values({ organization_id: s.org.id, user_id: late.id, role: 'admin' }).execute();
            insert.then(() => { settledEarly = true; }, () => { settledEarly = true; });
            await new Promise((r) => setTimeout(r, 300));
            expect(settledEarly).toBe(false);
        });
        await expect(insert).rejects.toThrow(/Organization not found/);
        expect(await count(sql`SELECT count(*)::int AS n FROM organization_members WHERE organization_id = ${s.org.id}`)).toBe(0);
    });

    it('the slug of a deleted organization cannot be taken first, and the delete never collides', async () => {
        const victim = await seedOrganization('victim');
        const squatter = await seedOrganization('squatter');
        // Every slug a user can choose, or a name can produce, for it.
        await expect(orgService.updateOrganization(squatter.org.id, squatter.owner.id, { slug: `deleted:${victim.org.id}` })).rejects.toThrow();
        await orgService.updateOrganization(squatter.org.id, squatter.owner.id, { slug: `deleted-${victim.org.id}` });
        const named = await orgService.createOrganization({ userId: squatter.owner.id, name: `Deleted ${victim.org.id}` });
        expect(named.slug).not.toContain(':');

        await orgService.deleteOrganization(victim.org.id, victim.owner.id);
        const row = await db.selectFrom('organizations').select('slug').where('id', '=', victim.org.id).executeTakeFirstOrThrow();
        expect(row.slug).toBe(`deleted:${victim.org.id}`);
    });

    it('only one of several purges racing records org.purged', async () => {
        const s = await seedOrganization('twice');
        await orgService.removeOrganization(s.org.id);
        const results = await Promise.allSettled([purgeOrganization(s.org.id), purgeOrganization(s.org.id), purgeOrganization(s.org.id)]);
        expect(results.filter((r) => r.status === 'fulfilled' && r.value !== null)).toHaveLength(1);
        expect(await count(sql`SELECT count(*)::int AS n FROM audit_log WHERE organization_id = ${s.org.id} AND action = 'org.purged'`)).toBe(1);
        expectAllZero(await rowsOf(s));
    });

    it('a deleted organization keeps its slot in the owner limit until the purge', async () => {
        const s = await seedOrganization('cap');
        await db.updateTable('users').set({ max_organizations: 1 }).where('id', '=', s.owner.id).execute();
        expect((await orgService.getUserOrganizationLimits(s.owner.id)).canCreate).toBe(false);

        await orgService.removeOrganization(s.org.id);
        const waiting = await orgService.getUserOrganizationLimits(s.owner.id);
        expect({ owned: waiting.owned, canCreate: waiting.canCreate }).toEqual({ owned: 1, canCreate: false });

        await purgeOrganization(s.org.id);
        const purged = await orgService.getUserOrganizationLimits(s.owner.id);
        expect({ owned: purged.owned, canCreate: purged.canCreate }).toEqual({ owned: 0, canCreate: true });
    });

    it('the span and trace totals of a purged organization go, of any hour, and the refresher copes with its changes', async () => {
        // Totals written directly: the backend test database has spans written
        // without marks by other tests, so its refresher never trusts (builds) them.
        const s = await seedOrganization('totals');
        const ids = s.projects.map((p) => p.id);
        for (const id of ids) {
            for (const hour of ['0001-01-01T00:00:00Z', '1960-06-01T00:00:00Z', new Date(Date.now() - 3 * DAY).toISOString()]) {
                await sql`
                    INSERT INTO span_totals (project_id, hour, service_name, operation_name, kind, status_code, root, lb, n, w, wd, mw, qs, ns)
                    VALUES (${id}, date_trunc('hour', ${hour}::timestamptz), 'api', NULL, NULL, NULL, TRUE, 0, 1, 1, 5, 1, '{1}', '{1}')
                `.execute(db);
                await sql`
                    INSERT INTO span_totals_volume (project_id, hour, spans, quanta)
                    VALUES (${id}, date_trunc('hour', ${hour}::timestamptz), 1, 1) ON CONFLICT DO NOTHING
                `.execute(db);
                await sql`
                    INSERT INTO trace_totals (project_id, hour, detail, service_name, root_service_name, root_operation_name, error, n, spans, ms, max_ms)
                    VALUES (${id}, date_trunc('hour', ${hour}::timestamptz), FALSE, 'api', 'api', NULL, FALSE, 1, 1, 5, 5)
                `.execute(db);
            }
        }
        const before = await totalsOf(ids);
        expect({ span: before.span_totals, volume: before.span_totals_volume, trace: before.trace_totals }).toEqual({ span: 6, volume: 6, trace: 6 });

        await orgService.removeOrganization(s.org.id);
        await purgeOrganization(s.org.id);
        const after = await totalsOf(ids);
        expect({ span: after.span_totals, volume: after.span_totals_volume, trace: after.trace_totals }).toEqual({ span: 0, volume: 0, trace: 0 });
        expectAllZero(await rowsOf(s));

        // The changes the deletes left name hours of a project that is gone.
        const { reservoir } = await import('../../../database/reservoir.js');
        await expect(refreshTotals(reservoir)).resolves.toBeUndefined();
    }, 170_000);

    it('a rename racing the delete does not write a slug back', async () => {
        const s = await seedOrganization('rename');
        await orgService.removeOrganization(s.org.id);
        await expect(orgService.updateOrganization(s.org.id, s.owner.id, { name: 'Back' })).rejects.toThrow('Organization not found');
        const row = await db.selectFrom('organizations').select('slug').where('id', '=', s.org.id).executeTakeFirstOrThrow();
        expect(row.slug).toBe(`deleted:${s.org.id}`);
    });
});

// ClickHouse and MongoDB, through the reservoir: see engineConfig.
for (const engine of ['clickhouse', 'mongodb'] as const) {
    const config = engineConfig(engine);
    describe.skipIf(!config)(`organization delete (${engine}, through the reservoir)`, () => {
        let res: Reservoir;

        beforeAll(async () => {
            res = await engineReservoir(engine, config!);
        }, 120_000);

        afterAll(async () => {
            await res?.close();
        });

        it('purges the logs, spans, traces, metrics and exemplars of the organization only', async () => {
            const target = await seedOrganization(`${engine}-t`, { telemetry: false });
            const other = await seedOrganization(`${engine}-o`, { telemetry: false });
            const t = target.projects.map((p) => p.id);
            const o = other.projects.map((p) => p.id);
            await seedEngine(res, t, target.org.id);
            await seedEngine(res, o, other.org.id);

            const before = await eventually(() => engineRows(res, engine, config!, t), (r) => r.logs === 4 && r.spans === 4 && r.metrics === 4);
            expect({ logs: before.logs, spans: before.spans, metrics: before.metrics }).toEqual({ logs: 4, spans: 4, metrics: 4 });
            if (engine === 'clickhouse') {
                const ch = before as Record<string, number>;
                expect(ch.metrics_hourly_rollup).toBeGreaterThan(0);
                expect(ch.metrics_daily_rollup).toBeGreaterThan(0);
                expect(ch.metric_exemplars).toBe(4);
                expect(ch.traces).toBe(4);
            }
            expect(before.traces).toBe(4);
            const otherBefore = await engineRows(res, engine, config!, o);

            await orgService.removeOrganization(target.org.id);
            const result = await purgeOrganization(target.org.id, { reservoir: res });
            expect(result?.projects).toBe(2);

            // ClickHouse deletes are mutations, applied in the background.
            const after = await eventually(() => engineRows(res, engine, config!, t), (r) => Object.values(r).every((n) => n === 0));
            expect(Object.fromEntries(Object.entries(after).filter(([, n]) => n !== 0))).toEqual({});
            expect(withoutBookkeeping(await engineRows(res, engine, config!, o))).toEqual(withoutBookkeeping(otherBefore));
            expectAllZero(await rowsOf(target));
        }, 180_000);

        it.skipIf(engine !== 'clickhouse')('purges a project with one mutation per table, not one per day', async () => {
            const target = await seedOrganization(`${engine}-days`, { telemetry: false });
            const [p] = target.projects.map((x) => x.id);
            const days = Array.from({ length: 20 }, (_, i) => new Date(Date.now() - (i + 1) * 86_400_000));
            await seedEngine(res, [p], target.org.id, days);
            await eventually(() => engineRows(res, engine, config!, [p]), (r) => r.logs === 20);

            await orgService.removeOrganization(target.org.id);
            await purgeOrganization(target.org.id, { reservoir: res });

            const base = `http://${config!.host}:${config!.port}/?database=${config!.database}&user=${config!.username}&password=${encodeURIComponent(config!.password)}`;
            const q = `SELECT table, count() FROM system.mutations WHERE database = currentDatabase() AND position(command, '${p}') > 0 GROUP BY table ORDER BY table FORMAT TSV`;
            const perTable = Object.fromEntries(
                (await (await fetch(`${base}&query=${encodeURIComponent(q)}`)).text())
                    .split('\n').filter(Boolean).map((line) => line.split('\t')).map(([t, n]) => [t, Number(n)]),
            );
            expect(perTable.logs).toBe(1);
            expect(perTable.spans).toBe(1);
            expect(Math.max(...Object.values(perTable) as number[])).toBe(1);
        }, 180_000);

        it('purges rows of any time (year 1, 1960, 2150)', async () => {
            const target = await seedOrganization(`${engine}-odd`, { telemetry: false });
            const t = target.projects.map((p) => p.id);
            await seedEngine(res, t, target.org.id, ODD_TIMES);
            const before = await eventually(() => engineRows(res, engine, config!, t, { anyTime: true }), (r) => r.logs >= 4);
            expect(before.logs).toBeGreaterThanOrEqual(4);

            await orgService.removeOrganization(target.org.id);
            expect(await purgeOrganization(target.org.id, { reservoir: res })).not.toBeNull();

            const after = await eventually(
                () => engineRows(res, engine, config!, t, { anyTime: true }),
                (r) => Object.values(r).every((n) => n === 0),
            );
            expect(Object.fromEntries(Object.entries(after).filter(([, n]) => n !== 0))).toEqual({});
        }, 180_000);
    });
}
