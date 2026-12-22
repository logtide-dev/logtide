/**
 * A database that shuts down reports twice on the same connection: its own
 * message, then the socket closing. The second must not end the process.
 */
import { describe, it, expect, vi } from 'vitest';

const { clients } = vi.hoisted(() => ({ clients: [] as any[] }));
vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');
  class Client extends EventEmitter {
    constructor() {
      super();
      clients.push(this);
    }
    connect = async () => {};
    query = async () => {};
    end = async () => {};
  }
  return { default: { Client }, Client };
});

import { NotificationManager } from '../../../modules/streaming/notification-manager.js';

describe('NotificationManager connection errors', () => {
  it('survives a second error on a connection it has given up', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manager = NotificationManager.getInstance();
    await manager.initialize('postgresql://u:p@127.0.0.1:1/x');
    const client = clients.at(-1);
    client.emit('error', new Error('terminating connection due to administrator command'));
    expect(() => client.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
    await manager.shutdown();
    vi.restoreAllMocks();
  });
});
