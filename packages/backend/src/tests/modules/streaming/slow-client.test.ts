import { describe, it, expect, afterEach, vi } from 'vitest';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';

// A live stream holds a bounded amount for a client that no longer reads.
// Real sockets; the database side is stubbed.

const MB = 1024 * 1024;
const big = (id: string) => ({ id, time: new Date(), service: 's', level: 'info', message: 'x'.repeat(MB / 4), metadata: {} });

vi.mock('../../../database/reservoir.js', () => ({
  reservoir: { getByIds: async ({ ids }: { ids: string[] }) => ids.map(big) },
  reservoirReady: Promise.resolve(),
}));
vi.mock('../../../modules/auth/verify-project-access.js', () => ({
  verifyProjectAccess: async () => true,
  assertProjectCapability: async () => {},
  assertProjectsCapability: async () => {},
  resolveProjectsAccess: async (ids: string[]) => ids,
}));
vi.mock('../../../modules/auth/guards.js', () => ({
  requireFullAccess: async () => true,
  resolveQueryProjectId: async () => 'p1',
}));
vi.mock('../../../modules/traces/service.js', () => ({
  tracesService: {
    listTraces: async () => ({
      traces: Array.from({ length: 100 }, (_, i) => ({
        trace_id: `${Date.now()}-${i}`,
        start_time: new Date(),
        padding: 'x'.repeat(MB / 4),
      })),
    }),
  },
}));
vi.mock('../../../modules/traces/list-params.js', () => ({
  TRACE_FILTER_QUERY_PROPERTIES: {},
  parseListScope: async () => ({ projectId: 'p1' }),
  resolveScopeProjects: async () => ['p1'],
}));

const { default: websocketRoutes } = await import('../../../modules/query/websocket.js');
const { default: tracesRoutes } = await import('../../../modules/traces/routes.js');
const { notificationManager } = await import('../../../modules/streaming/index.js');

let app: FastifyInstance;
const clients: net.Socket[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await app.close();
});

async function listen(register: (app: FastifyInstance) => Promise<unknown>): Promise<number> {
  app = Fastify({ forceCloseConnections: true });
  app.addHook('onRequest', async (request: any) => {
    request.user = { id: 'u1' };
  });
  await register(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  return (app.server.address() as net.AddressInfo).port;
}

/** Sends the request and never reads the answer. */
async function deafClient(port: number, path: string, headers: string[] = []): Promise<void> {
  const client = net.connect(port, '127.0.0.1');
  clients.push(client);
  client.on('error', () => {});
  client.pause();
  await new Promise<void>((resolve) => client.once('connect', () => resolve()));
  client.write([`GET ${path} HTTP/1.1`, 'Host: localhost', ...headers, '', ''].join('\r\n'));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const subscriber = () => Array.from((notificationManager as any).subscribers.values()).at(-1) as any;
const notify = (ids: string[]) =>
  subscriber().onNotification({ projectId: 'p1', logIds: ids, timestamp: new Date().toISOString() });
const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `l${from + i}`);

describe('a client that does not read', () => {
  const registerWs = async (a: FastifyInstance) => {
    await a.register(websocket);
    await a.register(websocketRoutes);
  };

  it('has a bounded amount held for it on the WebSocket', async () => {
    const port = await listen(registerWs);
    await deafClient(port, '/api/v1/logs/ws?projectId=p1', [
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Version: 13',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
    ]);
    await vi.waitFor(() => expect(subscriber()).toBeDefined());

    for (let i = 0; i < 20; i++) await notify(ids(8, i * 8)); // 40 MB of logs
    await sleep(200);

    const [socket] = Array.from((app as any).websocketServer.clients) as any[];
    expect(socket.bufferedAmount).toBeLessThan(5 * MB);
  });

  it('still gets every row when it does read', async () => {
    const port = await listen(registerWs);
    const received: string[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/logs/ws?projectId=p1`);
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === 'logs') received.push(...message.logs.map((log: { id: string }) => log.id));
      if (message.type === 'warning') received.push('warning');
    };
    await vi.waitFor(() => expect(subscriber()).toBeDefined());

    await notify(ids(8));
    await vi.waitFor(() => expect(received).toHaveLength(8), { timeout: 5000 });
    expect(received).not.toContain('warning');
    ws.close();
  });

  it('has a bounded amount held for it on an event stream', async () => {
    let response: any;
    const port = await listen(async (a) => {
      a.addHook('onRequest', async (_request, reply) => {
        response = reply.raw;
      });
      await a.register(tracesRoutes);
    });
    await deafClient(port, '/api/v1/traces/stream');
    await sleep(3500); // three polls of 25 MB each

    expect(response.writableLength).toBeLessThan(5 * MB);
  });
});
