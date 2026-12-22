// getByIds bounded in time, on the real databases: how much of the storage is
// read (chunks, parts, buckets) must not grow with the age of the data.
// Runs where write-failures-live does.

import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { isConformanceRequired, probeConformanceTarget, resolveConformanceTarget } from '../conformance/index.js';
import { parseConformanceEngines } from '../conformance/targets.js';
import type { LogRecord, StorageConfig } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

const engines = isConformanceRequired() ? ['timescale', 'clickhouse', 'mongodb'] : parseConformanceEngines();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SCHEMA = 'reservoir_ts_get_by_ids';

type Name = 'timescale' | 'clickhouse' | 'mongodb';

async function engineFor(name: Name) {
  const target = resolveConformanceTarget(name);
  await probeConformanceTarget(target);
  const config: StorageConfig =
    name === 'timescale'
      ? { ...target.config, schema: SCHEMA }
      : { ...target.config, database: `${target.config.database}_ids` };
  const Engine = name === 'timescale' ? TimescaleEngine : name === 'clickhouse' ? ClickHouseEngine : MongoDBEngine;
  const engine = new Engine(config);
  await engine.connect();
  if (engine instanceof TimescaleEngine) {
    await (engine as any).getPool().query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  }
  await engine.initialize();
  // The test compresses by hand: the policy's job would do it under its feet.
  if (engine instanceof TimescaleEngine) {
    await (engine as any).getPool().query(`SELECT remove_compression_policy('${SCHEMA}.logs', if_exists => TRUE)`);
  }
  return engine;
}

const log = (projectId: string, daysAgo: number): LogRecord => ({
  time: new Date(Date.now() - daysAgo * DAY), projectId, service: 'wazuh', level: 'warn', message: `day ${daysAgo}`,
});

/** One write per day, then what the database does on its own with old data. */
async function fill(engine: Awaited<ReturnType<typeof engineFor>>, projectId: string, days: number[]) {
  for (const day of days) await engine.ingestReturning([log(projectId, day)]);
  if (engine instanceof TimescaleEngine) {
    const pool = (engine as any).getPool();
    const { rows } = await pool.query(
      `SELECT format('%I.%I', chunk_schema, chunk_name) AS chunk FROM timescaledb_information.chunks
       WHERE hypertable_schema = '${SCHEMA}' AND hypertable_name = 'logs' AND NOT is_compressed AND range_end < now() - INTERVAL '8 days'`
    );
    for (const { chunk } of rows) await pool.query(`SELECT compress_chunk('${chunk}'::regclass)`);
  }
}

/** How much of the storage the engine's own getByIds query reads. */
async function read(
  engine: Awaited<ReturnType<typeof engineFor>>,
  params: { ids: string[]; projectId: string; from?: Date; to?: Date }
): Promise<number> {
  if (engine instanceof MongoDBEngine) {
    const col = (engine as any).logsCol();
    const find = vi.fn(col.find.bind(col));
    const spy = vi.spyOn(engine as any, 'logsCol').mockReturnValue({ find });
    expect(await engine.getByIds(params)).toHaveLength(1);
    spy.mockRestore();
    const plan = await col.find(find.mock.calls[0][0]).explain('executionStats');
    // Documents, which are buckets in a time series collection.
    const examined = [...JSON.stringify(plan).matchAll(/"totalDocsExamined":(\d+)/g)].map((m) => Number(m[1]));
    return Math.max(...examined);
  }
  const spy = vi.spyOn(engine as any, 'runQuery');
  expect(await engine.getByIds(params)).toHaveLength(1);
  const [first, second] = spy.mock.calls[0] as [any, unknown[]?];
  spy.mockRestore();
  if (engine instanceof TimescaleEngine) {
    const { rows } = await (engine as any).getPool().query(`EXPLAIN (FORMAT JSON) ${first}`, second);
    const plan = JSON.stringify(rows);
    // Chunks of the hypertable; the compressed twin of each has another prefix.
    return new Set([...plan.matchAll(/"Relation Name":"(_hyper_\d+_\d+_chunk)"/g)].map((m) => m[1])).size;
  }
  const result = await (engine as any)
    .getClient()
    .query({ query: `EXPLAIN indexes = 1 ${first.query}`, query_params: first.query_params, format: 'TabSeparatedRaw' });
  // What the last index (the one on the id) had to look through: the parts the time left.
  const parts = [...(await result.text()).matchAll(/Parts: \d+\/(\d+)/g)].map((m) => Number(m[1]));
  return parts[parts.length - 1];
}

for (const name of ['timescale', 'clickhouse', 'mongodb'] as const) {
  describe.skipIf(!engines.includes(name))(`getByIds in ${name}`, () => {
    it('reads no more as the data gets older, and finds the ends of the range', async () => {
      const engine = await engineFor(name);
      try {
        const projectId = randomUUID();
        const at = new Date(Date.now() - 10 * DAY);
        const { rows } = await engine.ingestReturning([{ ...log(projectId, 10), time: at }]);
        const ids = rows.map((r) => r.id);
        const around = { ids, projectId, from: new Date(at.getTime() - HOUR), to: new Date(at.getTime() + HOUR) };

        await fill(engine, projectId, [1, 20, 30]);
        const young = { bounded: await read(engine, around), whole: await read(engine, { ids, projectId }) };
        await fill(engine, projectId, Array.from({ length: 40 }, (_, i) => 40 + i * 9));
        const old = { bounded: await read(engine, around), whole: await read(engine, { ids, projectId }) };
        console.log(`SC16 getByIds ${name}: ${JSON.stringify({ young, old })}`);

        expect(old.bounded).toBe(young.bounded);
        expect(old.bounded).toBeGreaterThan(0);
        expect(old.bounded).toBeLessThanOrEqual(2);
        // The measure sees age: without the range it grows. MongoDB may answer from an index.
        if (name !== 'mongodb') expect(old.whole).toBeGreaterThan(young.whole);
        expect((await engine.getByIds({ ids, projectId, from: at, to: at })).length).toBe(1);
        expect((await engine.getByIds({ ids, projectId, from: new Date(at.getTime() + 1000) })).length).toBe(0);
        expect((await engine.getByIds({ ids, projectId, to: new Date(at.getTime() - 1000) })).length).toBe(0);
      } finally {
        await engine.disconnect();
      }
    }, 240_000);
  });
}
