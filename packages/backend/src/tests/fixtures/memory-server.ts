/**
 * The whole server with a database and a storage that answer at once and keep
 * nothing: started as a process of its own by memory-under-load.test.ts, which
 * gives it a small heap. Prints its port.
 */
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { apiKeysService } from '../../modules/api-keys/service.js';
import { build } from '../../server.js';

const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';

/** Answers any chain of calls; `rows` is what it ends in. */
function query(rows: unknown[]): unknown {
  const chain: unknown = new Proxy(() => {}, {
    get: (_target, name) => {
      if (name === 'then') return undefined;
      if (name === 'execute') return async () => rows;
      if (name === 'executeTakeFirst' || name === 'executeTakeFirstOrThrow') return async () => rows[0];
      return () => chain;
    },
  });
  return chain;
}
const project = { id: PROJECT, organization_id: ORGANIZATION, trace_sample_rate: 100, name: 'p', slug: 'p' };
Object.assign(db, {
  selectFrom: (table: string) => query(/^projects/.test(table) ? [project] : []),
  insertInto: () => query([]),
  updateTable: () => query([]),
  deleteFrom: () => query([]),
});
Object.assign(apiKeysService, {
  verifyApiKey: async () => ({ id: 'k', projectId: PROJECT, organizationId: ORGANIZATION, type: 'write', allowedOrigins: null }),
});

/** What a database costs the process: the parameters of the insert, for a moment. */
const store = async (records: Array<{ metadata?: unknown }>) => {
  const parameters = records.map((record) => JSON.stringify(record));
  await new Promise((resolve) => setTimeout(resolve, 200));
  return parameters.length;
};
Object.assign(reservoir, {
  ingestReturning: async (records: any[]) => {
    await store(records);
    return { ingested: records.length, failed: 0, unstored: [], rows: records.map((r, i) => ({ ...r, id: String(i) })) };
  },
  ingestSpans: async (spans: any[]) => ({ ingested: await store(spans), failed: 0, unstored: [] }),
  ingestMetrics: async (metrics: any[]) => ({ ingested: await store(metrics), failed: 0, unstored: [] }),
});

const app = await build({ logger: false });
await app.listen({ port: 0, host: '127.0.0.1' });
const { port } = app.server.address() as { port: number };
process.stdout.write(`listening on ${port}\n`);
