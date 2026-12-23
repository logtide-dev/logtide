// Live streams of a client that is already gone, and of nobody in particular. No database.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const mocks = vi.hoisted(() => ({
  mode: 'standard',
  queryLogs: vi.fn(),
  listTraces: vi.fn(),
  getDetectionEvents: vi.fn(),
  listUpdatedSince: vi.fn(),
  watchAccess: vi.fn((_watch: { stillAllowed: () => Promise<boolean> }) => () => {}),
}));

// Every query finds nothing.
vi.mock('../../../database/index.js', () => {
  const chain: any = new Proxy(
    {},
    { get: (_t, name) => (name === 'executeTakeFirst' ? async () => undefined : name === 'then' ? undefined : () => chain) },
  );
  return { db: chain };
});
vi.mock('../../../database/reservoir.js', () => ({ reservoir: {}, reservoirReady: Promise.resolve() }));
vi.mock('../../../queue/connection.js', () => ({
  getConnection: () => null,
  getPublisher: () => null,
  isRedisAvailable: () => false,
  createQueue: () => ({ add: vi.fn() }),
  createWorker: () => ({ on: vi.fn() }),
}));
vi.mock('../../../modules/settings/service.js', () => ({
  settingsService: { getAuthMode: async () => mocks.mode },
}));
vi.mock('../../../modules/audit-log/service.js', () => ({ auditLogService: { record: vi.fn() } }));
vi.mock('../../../modules/query/service.js', async (original) => ({
  ...(await original<object>()),
  queryService: { queryLogs: mocks.queryLogs },
}));
vi.mock('../../../modules/traces/service.js', async (original) => ({
  ...(await original<object>()),
  tracesService: { listTraces: mocks.listTraces },
}));
vi.mock('../../../modules/siem/service.js', () => ({
  SiemService: vi.fn(function () {
    return { getDetectionEvents: mocks.getDetectionEvents };
  }),
}));
vi.mock('../../../modules/incidents/service.js', () => ({
  incidentsService: { listUpdatedSince: mocks.listUpdatedSince },
}));
vi.mock('../../../modules/organizations/service.js', async (original) => ({
  ...(await original<object>()),
  OrganizationsService: vi.fn(function () {
    return { getUserOrganizations: async () => [{ id: ORG }] };
  }),
}));
vi.mock('../../../modules/streaming/access-watch.js', async (original) => ({
  ...(await original<object>()),
  watchAccess: mocks.watchAccess,
}));

const ORG = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';

const { default: queryRoutes } = await import('../../../modules/query/routes.js');
const { default: tracesRoutes } = await import('../../../modules/traces/routes.js');
const { registerSiemSseRoutes } = await import('../../../modules/siem/sse-events.js');
const { default: websocketRoutes } = await import('../../../modules/query/websocket.js');
const { takeStreamSlot, MAX_STREAMS_PER_READER } = await import('../../../modules/streaming/stream-slots.js');

const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify();
  app.addHook('onRoute', (route) => {
    if (route.method === 'GET') handlers.set(route.url, route.handler as any);
  });
  await app.register(queryRoutes);
  await app.register(tracesRoutes);
  await app.register(registerSiemSseRoutes);
  await app.register(websocketRoutes);
  await app.ready();
});
afterAll(() => app.close());
beforeEach(() => {
  mocks.mode = 'standard';
  vi.clearAllMocks();
  mocks.queryLogs.mockResolvedValue({ logs: [] });
});

function fakeReply(destroyed: boolean) {
  const reply: any = {
    raw: { destroyed, setHeader: vi.fn(), write: vi.fn(() => true), once: vi.fn(), on: vi.fn(), end: vi.fn() },
    hijack: vi.fn(),
    code: vi.fn(() => reply),
    status: vi.fn(() => reply),
    send: vi.fn(() => reply),
  };
  return reply;
}
const request = (query: object, who: object) => ({
  query,
  headers: {},
  raw: { on: vi.fn() },
  log: { error: vi.fn() },
  ...who,
});
const apiKey = { apiKeyId: 'key-1', apiKeyType: 'full', projectId: PROJECT };

const streams = [
  { url: '/api/v1/logs/stream', query: { projectId: PROJECT }, who: apiKey, reader: 'key:key-1' },
  { url: '/api/v1/traces/stream', query: { projectId: PROJECT }, who: apiKey, reader: 'key:key-1' },
  { url: '/api/v1/siem/events', query: { organizationId: ORG }, who: { user: { id: 'u1' } }, reader: 'u1' },
];

/** All the places of the reader can be taken, and are given back. */
async function allPlacesFree(reader: string) {
  const taken = [];
  for (let i = 0; i < MAX_STREAMS_PER_READER; i++) taken.push(await takeStreamSlot(reader));
  const free = taken.every(Boolean);
  taken.forEach((release) => release?.());
  return free;
}

describe.each(streams)('$url for a client already gone', ({ url, query, who, reader }) => {
  it('sets nothing up and keeps no place', async () => {
    vi.useFakeTimers();
    try {
      const reply = fakeReply(true);
      await handlers.get(url)!(request(query, who), reply);
      expect(reply.hijack).toHaveBeenCalled();
      expect(reply.raw.setHeader).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(mocks.watchAccess).not.toHaveBeenCalled();
      expect(await allPlacesFree(reader)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.each(streams.slice(0, 2))('$url opened without accounts and without a ticket', ({ url, query }) => {
  it('passes the access check while accounts stay off', async () => {
    mocks.mode = 'none';
    vi.useFakeTimers();
    try {
      await handlers.get(url)!(request(query, {}), fakeReply(false));
      const { stillAllowed } = mocks.watchAccess.mock.calls[0][0];
      expect(await stillAllowed()).toBe(true);
      mocks.mode = 'standard';
      expect(await stillAllowed()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('websocket client gone before the answer to an invalid query', () => {
  it.each([
    { searchMode: 'nope' },
    { q: ['a', 'b'] },
    { metadata_filters: '{' },
  ])('keeps no place (%o)', async (bad) => {
    // verifyProjectAccess finds a project for this route.
    const access = await import('../../../modules/auth/verify-project-access.js');
    vi.spyOn(access, 'verifyProjectAccess').mockResolvedValue(true);
    const socket = { readyState: 3, once: vi.fn(), on: vi.fn(), send: vi.fn(), close: vi.fn() };
    await handlers.get('/api/v1/logs/ws')!(socket, { query: { projectId: PROJECT, ...bad }, user: { id: 'u2' } });
    expect(await allPlacesFree('u2')).toBe(true);
  });
});
