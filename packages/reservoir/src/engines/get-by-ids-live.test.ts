// getByIds bounded in time, on the real databases. Runs where write-failures-live does.

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isConformanceRequired, probeConformanceTarget, resolveConformanceTarget } from '../conformance/index.js';
import { parseConformanceEngines } from '../conformance/targets.js';
import type { LogRecord, StorageConfig } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

const engines = isConformanceRequired() ? ['timescale', 'clickhouse', 'mongodb'] : parseConformanceEngines();
const HOUR = 3_600_000;

async function engineFor(name: 'timescale' | 'clickhouse' | 'mongodb') {
  const target = resolveConformanceTarget(name);
  await probeConformanceTarget(target);
  const config: StorageConfig =
    name === 'timescale'
      ? { ...target.config, schema: 'reservoir_ts_get_by_ids' }
      : { ...target.config, database: `${target.config.database}_ids` };
  const Engine = name === 'timescale' ? TimescaleEngine : name === 'clickhouse' ? ClickHouseEngine : MongoDBEngine;
  const engine = new Engine(config);
  await engine.connect();
  await engine.initialize();
  return engine;
}

for (const name of ['timescale', 'clickhouse', 'mongodb'] as const) {
  describe.skipIf(!engines.includes(name))(`getByIds in ${name}`, () => {
    it('reads only the stretch of time it is given, ends included', async () => {
      const engine = await engineFor(name);
      try {
        const projectId = randomUUID();
        const at = new Date(Date.now() - 30 * 24 * HOUR);
        const log: LogRecord = { time: at, projectId, service: 'wazuh', level: 'warn', message: 'x' };
        const { rows } = await engine.ingestReturning([log]);
        const ids = rows.map((r) => r.id);
        const found = async (from?: Date, to?: Date) => (await engine.getByIds({ ids, projectId, from, to })).length;
        expect(await found()).toBe(1);
        expect(await found(at, at)).toBe(1);
        expect(await found(new Date(at.getTime() - HOUR), new Date(at.getTime() + HOUR))).toBe(1);
        expect(await found(new Date(at.getTime() + 1000))).toBe(0);
        expect(await found(undefined, new Date(at.getTime() - 1000))).toBe(0);
      } finally {
        await engine.disconnect();
      }
    }, 120_000);
  });
}
