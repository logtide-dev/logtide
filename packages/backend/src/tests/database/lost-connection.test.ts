// A connection that is lost while somebody uses it. No database: the pool is a fake.
import { EventEmitter } from 'node:events';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { clients } = vi.hoisted(() => ({ clients: [] as EventEmitter[] }));
vi.mock('pg', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class Client extends Emitter {
    query = vi.fn(async () => ({ rows: [] }));
    release = vi.fn();
  }
  class Pool extends Emitter {
    private readonly client = new Client();
    query = vi.fn(async () => ({ rows: [] }));
    async connect() {
      if (!clients.includes(this.client)) clients.push(this.client);
      return this.client;
    }
    async end() {}
  }
  return { default: { Pool, Client }, Pool, Client };
});

// The setup of the suite has loaded the real pool already: a copy with the fake one is needed.
let db: typeof import('../../database/connection.js').db;
let pool: typeof import('../../database/connection.js').pool;

beforeAll(async () => {
  vi.resetModules();
  ({ db, pool } = await import('../../database/connection.js'));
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
});
