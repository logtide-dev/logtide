// ============================================================================
// getMetricSourceSeries reads the points of its window, on every engine
// ============================================================================
// The Sources, host and service pages ask for the newest minutes of the
// points and take the rest from a table, so the cost of the page is the cost
// of this read. A day of points is stored and the last minutes asked for: the
// statement the engine really sends is explained, and reading much more than
// the window fails the test.
//
//   RESERVOIR_CONFORMANCE_REQUIRED=1 npx vitest run src/engines/metric-source-series-plans.test.ts
//
// Own namespaces next to the conformance ones, dropped before and after.

import pg from 'pg';
import { createClient } from '@clickhouse/client';
import { Collection, MongoClient, type Document } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { CONFORMANCE_NAMESPACE_PATTERN, isConformanceRequired, probeConformanceTarget, resolveConformanceTarget } from '../conformance/targets.js';
import type { EngineType, MetricRecord } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

const SCHEMA = 'reservoir_metric_sources_plans';
const PROJECT = '00000000-0000-4000-8000-0000000b1b01';
const END = Date.UTC(2026, 2, 4, 12, 0, 0);
const DAY = 86_400_000;
const NAMES = ['app.requests', 'pve.up', 'system.cpu.utilization', 'system.memory.usage'];
const TAIL = { projectId: PROJECT, from: new Date(END - 7 * 60_000), to: new Date(END), keys: ['host.name', 'service.name'] };

/** One point per name and host every `stepMs` for a day. */
function points(stepMs: number): MetricRecord[] {
  const out: MetricRecord[] = [];
  for (let t = END - DAY; t <= END; t += stepMs) {
    for (const metricName of NAMES) {
      for (const host of ['a', 'b']) {
        out.push({
          time: new Date(t), organizationId: '00000000-0000-4000-8000-0000000b1b00', projectId: PROJECT, metricName, metricType: 'gauge', value: 1, serviceName: 'agent',
          attributes: {}, resourceAttributes: { 'host.name': host, 'service.name': 'agent', 'os.description': 'x'.repeat(200) },
        } as MetricRecord);
      }
    }
  }
  return out;
}

const EXPECTED = NAMES.flatMap((n) => ['a', 'b'].map((h) => `${n} ${h}`)).sort();
const seen = (series: Array<{ metricName: string; values: Record<string, string> }>) => series.map((s) => `${s.metricName} ${s.values['host.name']}`).sort();

async function reachable(engine: EngineType, skip: (note?: string) => void) {
  const target = resolveConformanceTarget(engine);
  try {
    await probeConformanceTarget(target);
  } catch (err) {
    if (isConformanceRequired()) throw err;
    skip(`${engine} is not reachable`);
  }
  return target;
}

describe('getMetricSourceSeries reads its window only', () => {
  it('timescale', async ({ skip }) => {
    const { config } = await reachable('timescale', skip);
    const pool = new pg.Pool({ host: config.host, port: config.port, database: config.database, user: config.username, password: config.password, max: 2 });
    const engine = new TimescaleEngine({ ...config, schema: SCHEMA }, { pool });
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await engine.connect();
      await engine.initialize();
      const all = points(120_000);
      for (let i = 0; i < all.length; i += 1000) await engine.ingestMetrics(all.slice(i, i + 1000));
      await pool.query(`ANALYZE ${SCHEMA}.metrics`);
      const query = vi.spyOn(pool, 'query');
      const { series } = await engine.getMetricSourceSeries(TAIL);
      expect(seen(series)).toEqual(EXPECTED);
      const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
      query.mockRestore();
      const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      let read = 0;
      const walk = (node: Record<string, any>): void => {
        if (node['Relation Name']) read += (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'];
        for (const child of node.Plans ?? []) walk(child);
      };
      walk(rows[0]['QUERY PLAN'][0].Plan);
      expect(read).toBeGreaterThan(0);
      expect(read, JSON.stringify(rows[0]['QUERY PLAN'])).toBeLessThan(all.length / 20);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await engine.disconnect();
      await pool.end().catch(() => undefined);
    }
  }, 120_000);

  it('clickhouse', async ({ skip }) => {
    const { config } = await reachable('clickhouse', skip);
    const database = `${process.env.RESERVOIR_CH_DATABASE ?? 'ux16_rch'}_sources`;
    expect(database).toMatch(CONFORMANCE_NAMESPACE_PATTERN);
    const url = `http://${config.host}:${config.port}`;
    const login = { username: config.username, password: config.password };
    const admin = createClient({ url, ...login });
    const client = createClient({ url, ...login, database });
    const engine = new ClickHouseEngine({ ...config, database }, { client, insertFlushMs: 50, traceSummaryFlushMs: 0 });
    try {
      await admin.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await engine.connect();
      await engine.initialize();
      // Enough points per name to fill several granules: one every 2 seconds, in one part.
      const total = NAMES.length * 2 * (DAY / 2000);
      await client.command({
        query: `INSERT INTO metrics (time, project_id, metric_name, metric_type, value, service_name, resource_attributes)
                SELECT fromUnixTimestamp64Milli(toInt64(${END} - intDiv(number, 8) * 2000)), '${PROJECT}',
                       ['${NAMES.join("','")}'][intDiv(number % 8, 2) + 1], 'gauge', 1, 'agent',
                       concat('{"host.name":"', ['a','b'][number % 2 + 1], '","service.name":"agent"}')
                FROM numbers(${total})`,
      });
      await client.command({ query: 'OPTIMIZE TABLE metrics FINAL' });
      const query = vi.spyOn(client, 'query');
      const { series } = await engine.getMetricSourceSeries(TAIL);
      expect(seen(series)).toEqual(EXPECTED);
      const sent = query.mock.calls[0][0];
      query.mockRestore();
      const estimate = await client.query({ query: `EXPLAIN ESTIMATE ${sent.query}`, query_params: sent.query_params, format: 'JSONEachRow' });
      const rows = await estimate.json<{ rows: string }>();
      const read = rows.reduce((sum, r) => sum + Number(r.rows), 0);
      // One or two granules per name, the smallest read there is.
      expect(read).toBeGreaterThan(0);
      expect(read).toBeLessThanOrEqual(NAMES.length * 2 * 8192);
      expect(read).toBeLessThan(total / 4);
    } finally {
      await engine.disconnect().catch(() => undefined);
      await admin.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await client.close().catch(() => undefined);
      await admin.close();
    }
  }, 120_000);

  it('mongodb', async ({ skip }) => {
    const { config } = await reachable('mongodb', skip);
    const database = `${process.env.RESERVOIR_MG_DATABASE ?? 'ux16_rmg'}_sources`;
    expect(database).toMatch(CONFORMANCE_NAMESPACE_PATTERN);
    const client = new MongoClient(`mongodb://${config.host}:${config.port}/`);
    const engine = new MongoDBEngine({ ...config, database });
    try {
      await client.connect();
      await client.db(database).dropDatabase();
      await engine.connect();
      await engine.initialize();
      const all = points(300_000);
      await engine.ingestMetrics(all);
      const aggregate = vi.spyOn(Collection.prototype, 'aggregate');
      const { series } = await engine.getMetricSourceSeries(TAIL);
      expect(seen(series)).toEqual(EXPECTED);
      const pipeline = aggregate.mock.calls[0][0] as Document[];
      aggregate.mockRestore();
      const explain = JSON.stringify(await client.db(database).collection('metrics').aggregate(pipeline).explain('executionStats'));
      expect(explain).not.toContain('COLLSCAN');
      const read = Number(/"totalDocsExamined":(\d+)/.exec(explain)?.[1]);
      expect(read).toBeGreaterThan(0);
      expect(read).toBeLessThan(all.length / 20);
    } finally {
      await engine.disconnect().catch(() => undefined);
      await client.db(database).dropDatabase();
      await client.close();
    }
  }, 120_000);
});
