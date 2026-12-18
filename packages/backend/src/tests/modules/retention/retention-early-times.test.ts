import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sql } from 'kysely';
import type { Reservoir } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { retentionService } from '../../../modules/retention/index.js';
import { createTestOrganization, createTestProject } from '../../helpers/factories.js';
import {
    count,
    engineConfig,
    engineReservoir,
    engineRows,
    eventually,
    seedEngine,
    uid,
} from '../../helpers/org-data.js';

// Ingestion keeps any timestamp (people migrate old data); retention must
// still expire rows dated before 1970, such as year 1 from a zero time.
const YEAR_1 = new Date('0001-01-01T00:00:00Z');
const YEAR_1960 = new Date('1960-06-01T00:00:00Z');
const EARLY = [YEAR_1, YEAR_1960];
// The nightly drop is global: a cutoff before any other test's data.
const DROP_CUTOFF = new Date('1971-01-01T00:00:00Z');

/** One of each signal at each time, as SQL rows (times as ISO strings, exact for year 1). */
async function seedTimescale(organizationId: string, projectId: string, times: Date[]) {
    for (const time of times) {
        const t = time.toISOString();
        const traceId = uid();
        await sql`INSERT INTO logs (project_id, service, level, message, time) VALUES (${projectId}, 'api', 'info', 'm', ${t})`.execute(db);
        await sql`
            INSERT INTO spans (time, span_id, trace_id, organization_id, project_id, service_name, operation_name, start_time, end_time, duration_ms)
            VALUES (${t}, ${uid().slice(0, 16)}, ${traceId}, ${organizationId}, ${projectId}, 'api', 'op', ${t}, ${t}, 1)
        `.execute(db);
        await sql`
            INSERT INTO traces (trace_id, organization_id, project_id, service_name, start_time, end_time, duration_ms)
            VALUES (${traceId}, ${organizationId}, ${projectId}, 'api', ${t}, ${t}, 1)
        `.execute(db);
        const metric = await sql<{ id: string }>`
            INSERT INTO metrics (time, organization_id, project_id, metric_name, metric_type, value, service_name)
            VALUES (${t}, ${organizationId}, ${projectId}, 'm', 'gauge', 1, 'api') RETURNING id
        `.execute(db);
        await sql`
            INSERT INTO metric_exemplars (time, metric_id, organization_id, project_id, exemplar_value)
            VALUES (${t}, ${metric.rows[0].id}, ${organizationId}, ${projectId}, 1)
        `.execute(db);
    }
}

async function timescaleRows(projectId: string) {
    const rows: Record<string, number> = {};
    for (const table of ['logs', 'spans', 'traces', 'metrics', 'metric_exemplars']) {
        rows[table] = await count(sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE project_id = ${projectId}`);
    }
    return rows;
}

const each = (n: number) => ({ logs: n, spans: n, traces: n, metrics: n, metric_exemplars: n });

describe('retention of rows before 1970 (TimescaleDB)', () => {
    it('the organization retention expires rows of year 1 and 1960 with the old ones, and keeps the recent ones', async () => {
        const org = await createTestOrganization();
        await db.updateTable('organizations').set({ retention_days: 30 }).where('id', '=', org.id).execute();
        const project = await createTestProject({ organizationId: org.id });
        const other = await createTestProject({ organizationId: org.id });
        await seedTimescale(org.id, project.id, [...EARLY, new Date(Date.now() - 40 * 86_400_000), new Date()]);
        await seedTimescale(org.id, other.id, [new Date()]);
        expect(await timescaleRows(project.id)).toEqual(each(4));

        for (const [first, last] of [[YEAR_1, YEAR_1], [YEAR_1960, YEAR_1960], [new Date(Date.now() - 40 * 86_400_000), new Date()]]) {
            await sql`
                INSERT INTO metric_sources (project_id, host_name, service_name, metric_name, first_seen_at, last_seen_at)
                VALUES (${project.id}, 'h', 'api', 'm', ${first.toISOString()}, ${last.toISOString()})
            `.execute(db);
        }

        const result = await retentionService.executeRetentionForOrganization(org.id, 30, org.name);
        expect(result.error).toBeUndefined();
        expect(result.logsDeleted).toBe(3);
        // Metric sources of 1, 1960 gone; the recent run kept, starting at the cutoff.
        expect(await count(sql`SELECT count(*)::int AS n FROM metric_sources WHERE project_id = ${project.id}`)).toBe(1);
        expect(await timescaleRows(project.id)).toEqual(each(1));
        expect(await timescaleRows(other.id)).toEqual(each(1));
    });

    it('the nightly drop reaches chunks before 1970', async () => {
        const org = await createTestOrganization();
        const project = await createTestProject({ organizationId: org.id });
        await seedTimescale(org.id, project.id, [...EARLY, new Date()]);

        await reservoir.dropOlderThan(DROP_CUTOFF);
        expect(await timescaleRows(project.id)).toEqual(each(1));
    });
});

// ClickHouse and MongoDB through the reservoir, with the calls of the
// retention: no lower bound up to the cutoff, logs up to 1970 first.
for (const engine of ['clickhouse', 'mongodb'] as const) {
    const config = engineConfig(engine);
    describe.skipIf(!config)(`retention of rows before 1970 (${engine}, through the reservoir)`, () => {
        let res: Reservoir;

        beforeAll(async () => {
            res = await engineReservoir(engine, config!);
        }, 120_000);

        afterAll(async () => {
            await res?.close();
        });

        const counts = (ids: string[]) => engineRows(res, engine, config!, ids, { anyTime: true });
        /** n of each signal (exemplars on ClickHouse only, where they are counted). */
        const recentOnly = (r: Record<string, number>, n: number) =>
            r.logs === n && r.spans === n && r.metrics === n && r.traces === n && (r.metric_exemplars ?? n) === n;

        it('the organization retention expires them', async () => {
            const ids = [uid(), uid()];
            await seedEngine(res, ids, uid(), [...EARLY, new Date(Date.now() - 40 * 86_400_000), new Date()]);
            // Every write visible first (ClickHouse inserts may land a moment later).
            await eventually(() => counts(ids), (r) => recentOnly(r, 8));

            const cutoff = new Date(Date.now() - 30 * 86_400_000);
            await res.deleteSpansByTimeRange({ projectId: ids, to: cutoff });
            await res.deleteMetricsByTimeRange({ projectId: ids, to: cutoff });
            await res.deleteByTimeRange({ projectId: ids, to: new Date(0) });
            await res.deleteByTimeRange({ projectId: ids, from: new Date(0), to: cutoff });

            const after = await eventually(() => counts(ids), (r) => recentOnly(r, 2));
            expect({ logs: after.logs, spans: after.spans, traces: after.traces, metrics: after.metrics }).toEqual({
                logs: 2, spans: 2, traces: 2, metrics: 2,
            });
            if (engine === 'clickhouse') expect((after as Record<string, number>).metric_exemplars).toBe(2);
        }, 180_000);

        it('the nightly drop expires them', async () => {
            const ids = [uid()];
            await seedEngine(res, ids, uid(), [...EARLY, new Date()]);
            await eventually(() => counts(ids), (r) => recentOnly(r, 3));

            await res.dropOlderThan(DROP_CUTOFF);

            const after = await eventually(() => counts(ids), (r) => recentOnly(r, 1));
            expect({ logs: after.logs, spans: after.spans, traces: after.traces, metrics: after.metrics }).toEqual({
                logs: 1, spans: 1, traces: 1, metrics: 1,
            });
            if (engine === 'clickhouse') expect((after as Record<string, number>).metric_exemplars).toBe(1);
        }, 180_000);
    });
}
