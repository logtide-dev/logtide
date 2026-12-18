import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Reservoir } from '@logtide/reservoir';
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
import { createTestOrganization, createTestUser } from '../../helpers/factories.js';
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
    type Seeded,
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
            }
            const otherBefore = await engineRows(res, engine, config!, o);

            await orgService.removeOrganization(target.org.id);
            const result = await purgeOrganization(target.org.id, { reservoir: res });
            expect(result?.projects).toBe(2);

            // ClickHouse deletes are mutations, applied in the background.
            const after = await eventually(() => engineRows(res, engine, config!, t), (r) => Object.values(r).every((n) => n === 0));
            expect(Object.fromEntries(Object.entries(after).filter(([, n]) => n !== 0))).toEqual({});
            expect(await engineRows(res, engine, config!, o)).toEqual(otherBefore);
            expectAllZero(await rowsOf(target));
        }, 180_000);
    });
}
