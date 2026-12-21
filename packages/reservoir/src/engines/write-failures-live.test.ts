// One row that a real ClickHouse or MongoDB cannot take, among others that it
// can. Opt-in, like conformance/live.test.ts: RESERVOIR_CONFORMANCE_ENGINES
// lists the engines and RESERVOIR_*_URL says where they are.

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { probeConformanceTarget, resolveConformanceTarget } from '../conformance/index.js';
import { parseConformanceEngines } from '../conformance/targets.js';
import type { LogRecord } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';

const engines = parseConformanceEngines();
const CASES: Array<['clickhouse' | 'mongodb', Partial<LogRecord>]> = [
  ['clickhouse', { id: 'not a uuid' }],
  ['mongodb', { metadata: { 'a\u0000b': 1 } }],
];

describe.each(CASES)('a refused row on %s', (name, bad) => {
  it.skipIf(!engines.includes(name))('is left out and the others are stored once', async () => {
    const target = resolveConformanceTarget(name);
    await probeConformanceTarget(target);
    const engine = name === 'clickhouse' ? new ClickHouseEngine(target.config) : new MongoDBEngine(target.config);
    await engine.connect();
    try {
      await engine.initialize();
      const projectId = randomUUID();
      const time = new Date();
      const logs = Array.from({ length: 20 }, (_, i): LogRecord => ({
        time, projectId, service: 'api', level: 'info', message: `m${i}`, ...(i === 7 ? bad : {}),
      }));
      const result = await engine.ingestReturning(logs);
      expect(result).toMatchObject({ ingested: 19, failed: 1, unstored: [{ index: 7, refused: true }] });
      const { logs: stored } = await engine.query({
        projectId, from: new Date(time.getTime() - 1000), to: new Date(time.getTime() + 1000), limit: 100,
      });
      expect(stored.map((l) => l.message).sort()).toEqual(logs.filter((_, i) => i !== 7).map((l) => l.message).sort());
    } finally {
      await engine.disconnect();
    }
  });
});
