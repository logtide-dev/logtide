import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { OrganizationsService } from '../../../modules/organizations/service.js';
import { createTestApiKey, createTestContext, createTestSession, createTestUser } from '../../helpers/index.js';

// A live stream ends when its reader loses access: at once when the member is
// removed here, and within a minute otherwise. Those who keep access keep it.

const organizations = new OrganizationsService();

describe('live streams and lost access', () => {
  let app: FastifyInstance;
  let base: string;
  let organizationId: string;
  let projectId: string;
  let member: { id: string; userId: string; token: string };
  let ownerToken: string;
  const open: AbortController[] = [];
  const sockets: any[] = [];

  beforeAll(async () => {
    app = await build();
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const ctx = await createTestContext();
    organizationId = ctx.organization.id;
    projectId = ctx.project.id;
    ownerToken = (await createTestSession(ctx.user.id)).token;
    const user = await createTestUser();
    const row = await db
      .insertInto('organization_members')
      .values({ organization_id: organizationId, user_id: user.id, role: 'member' })
      .returning('id')
      .executeTakeFirstOrThrow();
    member = { id: row.id, userId: user.id, token: (await createTestSession(user.id)).token };
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const controller of open.splice(0)) controller.abort();
    for (const socket of sockets.splice(0)) socket.terminate();
  });

  async function socket(token: string) {
    const ws = await (app as any).injectWS(`/api/v1/logs/ws?projectId=${projectId}&token=${token}`);
    sockets.push(ws);
    const state = { code: 0 };
    ws.on('close', (code: number) => (state.code = code));
    return state;
  }

  /** A minute at a time: the timer starts only once the server has looked the reader up. */
  const minutePasses = (state: { code: number }) =>
    vi.waitFor(
      async () => {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(state.code).toBe(1008);
      },
      { timeout: 10_000, interval: 100 }
    );

  /** Reads an event stream in the background. */
  async function events(path: string, token: string) {
    const controller = new AbortController();
    open.push(controller);
    const response = await fetch(`${base}${path}${path.includes('?') ? '&' : '?'}token=${token}`, {
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const state = { text: '', ended: false };
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of response.body as any) state.text += decoder.decode(chunk);
      state.ended = true;
    })().catch(() => {});
    // At once: the first check of access comes a minute later.
    await vi.waitFor(() => expect(state.text).toContain('"type":"connected"'), { timeout: 2000 });
    return state;
  }

  const paths = () => [
    `/api/v1/logs/stream?projectId=${projectId}`,
    `/api/v1/traces/stream?projectId=${projectId}`,
    `/api/v1/siem/events?organizationId=${organizationId}`,
  ];

  const remove = () => organizations.deleteMember(organizationId, member.id, member.userId);

  it('ends the streams of a removed member at once and keeps the others', async () => {
    const removedSocket = await socket(member.token);
    const ownerSocket = await socket(ownerToken);
    const removed = await Promise.all(paths().map((path) => events(path, member.token)));
    const kept = await Promise.all(paths().map((path) => events(path, ownerToken)));

    await remove();

    await vi.waitFor(() => expect(removedSocket.code).toBe(1008), { timeout: 5000 });
    for (const stream of removed) {
      await vi.waitFor(() => expect(stream.ended).toBe(true), { timeout: 5000 });
      expect(stream.text).toContain('"type":"stopped"');
    }
    expect(ownerSocket.code).toBe(0);
    expect(kept.map((stream) => stream.ended)).toEqual([false, false, false]);
  });

  it('checks again every minute', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const removedSocket = await socket(member.token);
    const ownerSocket = await socket(ownerToken);

    await db.deleteFrom('organization_members').where('id', '=', member.id).execute();
    await minutePasses(removedSocket);
    expect(ownerSocket.code).toBe(0);
  });

  it('ends the stream of a disabled account', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const removedSocket = await socket(member.token);

    await db.updateTable('users').set({ disabled: true }).where('id', '=', member.userId).execute();
    await minutePasses(removedSocket);
  });

  it('ends the stream of a revoked API key', async () => {
    const key = await createTestApiKey({ projectId, type: 'full' });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const controller = new AbortController();
    open.push(controller);
    const response = await fetch(`${base}/api/v1/logs/stream?projectId=${projectId}`, {
      headers: { 'x-api-key': key.plainKey },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    let text = '';
    const read = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of response.body as any) text += decoder.decode(chunk);
    })();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(text).not.toContain('stopped');
    await db.updateTable('api_keys').set({ revoked: true }).where('id', '=', key.id).execute();
    await vi.advanceTimersByTimeAsync(60_000);

    await read;
    expect(text).toContain('"type":"stopped"');
  });

  it('keeps at most twenty live streams of one person open', async () => {
    // WebSocket and event streams count together.
    const first = await Promise.all(
      Array.from({ length: 19 }, () => events(`/api/v1/logs/stream?projectId=${projectId}`, member.token)),
    );
    const last = await socket(member.token);

    const refused = await socket(member.token);
    await vi.waitFor(() => expect(refused.code).toBe(1008), { timeout: 5000 });
    const answer = await fetch(`${base}/api/v1/traces/stream?projectId=${projectId}&token=${member.token}`);
    expect(answer.status).toBe(429);
    expect(first.map((s) => s.ended)).toEqual(Array(19).fill(false));
    expect(last.code).toBe(0);
  });
});
