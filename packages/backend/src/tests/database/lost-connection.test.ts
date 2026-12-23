// A connection that is lost while somebody uses it. No database: the pool is a fake.
import { EventEmitter } from 'node:events';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { clients, pools } = vi.hoisted(() => ({ clients: [] as EventEmitter[], pools: [] as EventEmitter[] }));
vi.mock('pg', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class Client extends Emitter {
    query = vi.fn(async () => ({ rows: [] }));
    release = vi.fn();
  }
  class Pool extends Emitter {
    private readonly client = new Client();
    query = vi.fn(async () => ({ rows: [] }));
    constructor() {
      super();
      pools.push(this);
    }
    async connect() {
      if (!clients.includes(this.client)) {
        clients.push(this.client);
        this.emit('connect', this.client);
      }
      return this.client;
    }
    async end() {}
  }
  return { default: { Pool, Client }, Pool, Client };
});

// Fresh copies on the fake: the setup of the whole suite has loaded the real ones already.
let db: typeof import('../../database/connection.js').db;
let pool: typeof import('../../database/connection.js').pool;
let queue: typeof import('../../queue/queue-factory.js');
beforeAll(async () => {
  vi.resetModules();
  ({ db, pool } = await import('../../database/connection.js'));
  queue = await import('../../queue/queue-factory.js');
});

describe('a connection lost while it is in use', () => {
  const lost = new Error('Connection terminated unexpectedly');

  it('does not end the process', async () => {
    const client = await pool.connect();
    // An 'error' event nobody listens to is thrown, and ends the process.
    expect(() => (client as unknown as EventEmitter).emit('error', lost)).not.toThrow();
  });

  it('nor when kysely uses it, which listens to nothing', async () => {
    await db.selectFrom('projects').select('id').execute();
    expect(() => clients[0].emit('error', lost)).not.toThrow();
  });

  it('is listened to once, however often the pool hands it out', async () => {
    const client = (await pool.connect()) as unknown as EventEmitter;
    const listeners = client.listenerCount('error');
    for (let i = 0; i < 20; i++) await pool.connect();
    expect(client.listenerCount('error')).toBe(listeners);
  });

  it('nor when the queue on postgres loses one of its own', async () => {
    queue.initializeQueueSystem({ backend: 'graphile', databaseUrl: 'postgresql://none' });
    const own = pools.at(-1) as unknown as typeof pool;
    expect(own).not.toBe(pool);
    const client = (await own.connect()) as unknown as EventEmitter;
    expect(() => client.emit('error', lost)).not.toThrow();
    await queue.shutdownQueueSystem();
  });
});
