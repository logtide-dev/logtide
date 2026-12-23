/**
 * Deliveries that carry only a channel id: the worker reads and decrypts the
 * secret when it sends. Database, queue and network are replaced.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';

const { queueAdd } = vi.hoisted(() => ({ queueAdd: vi.fn(async () => undefined) }));
vi.mock('../../../queue/connection.js', () => ({
  // The queue name is recorded as the first argument.
  createQueue: (name: string) => ({ add: (...args: unknown[]) => (queueAdd as any)(name, ...args) }),
}));
vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { config } from '../../../config/index.js';
import { hooks } from '../../../hooks/index.js';
import { sealSecret } from '../../../utils/secret-box.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { webhookDispatcher } from '../../../modules/webhooks/dispatcher.js';
import { webhookDeliveryService } from '../../../modules/webhooks/service.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { messagingProviders } from '../../../modules/notification-channels/providers/messaging.js';
import { processWebhookDelivery } from '../../../queue/jobs/webhook-delivery.js';
import { notifyMessagingTargets } from '../../../modules/notification-channels/dispatch.js';
import type { ChannelMessage } from '../../../modules/webhooks/types.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const CHANNEL = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'SEGRETO-riconoscibile-1234567890';
const AAD = { organizationId: ORG, rowId: CHANNEL, field: 'token' };
const mutable = config as { LOGTIDE_ENCRYPTION_KEY?: string };

const message: ChannelMessage = { title: 'T', body: 'B', action: 'trigger', dedupKey: 'monitor:1' };

let rows: Map<string, any>;
let requests: { url: string; headers: any; body: string }[];
let respond: () => Response;
let channel: any;
let attempts: any[];

beforeEach(() => {
  mutable.LOGTIDE_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  rows = new Map();
  requests = [];
  attempts = [];
  respond = () => new Response('{"ok":true}', { status: 200 });
  channel = {
    id: CHANNEL,
    organizationId: ORG,
    type: 'ntfy',
    enabled: true,
    config: { serverUrl: 'https://ntfy.example.test', topic: 'ops', token: sealSecret(TOKEN, AAD) },
  };

  // A stand-in provider that puts the secret in the URL, a header and the body.
  vi.spyOn(messagingProviders, 'ntfy', 'get').mockReturnValue({
    buildRequest: (c: any, m: ChannelMessage) => ({
      url: `https://api.example.test/bot${c.token}/send`,
      method: 'POST' as const,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` },
      body: { token: c.token, text: m.title },
    }),
    explainError: (_status: number, body: string) => `chat not found ${body}`,
  });
  vi.spyOn(notificationChannelsService, 'getChannel').mockImplementation(async (id, org) =>
    channel && id === channel.id && org === channel.organizationId ? channel : null
  );
  vi.spyOn(webhookDeliveryService, 'findInFlightDelivery').mockResolvedValue(undefined);
  vi.spyOn(webhookDeliveryService, 'createDelivery').mockImplementation(async (input) => {
    const row = {
      id: 'delivery-1',
      organization_id: input.organizationId,
      event_type: input.eventType,
      event_id: input.eventId,
      url: input.url,
      status: 'pending',
      attempt_count: 0,
      max_attempts: input.maxAttempts,
      last_error: null,
      metadata: JSON.parse(JSON.stringify(input.metadata)),
    };
    rows.set(row.id, row);
    return row as never;
  });
  vi.spyOn(webhookDeliveryService, 'getDelivery').mockImplementation(async (id) => rows.get(id));
  vi.spyOn(webhookDeliveryService, 'recordAttempt').mockImplementation(async (_id, a) => {
    attempts.push(a);
  });
  vi.spyOn(webhookDeliveryService, 'markDelivered').mockImplementation(async (id) => {
    rows.get(id).status = 'delivered';
  });
  vi.spyOn(webhookDeliveryService, 'markDead').mockImplementation(async (id, count, error) => {
    Object.assign(rows.get(id), { status: 'dead', attempt_count: count, last_error: error });
  });
  vi.spyOn(webhookDeliveryService, 'markRetrying').mockImplementation(async (id, count, _at, error) => {
    Object.assign(rows.get(id), { status: 'failed', attempt_count: count, last_error: error });
  });
  __setSafeFetchImpl(async (url, init) => {
    requests.push({ url: String(url), headers: init.headers, body: init.body as string });
    return respond();
  });
  queueAdd.mockClear();
});

afterEach(() => {
  __setSafeFetchImpl(null);
  vi.restoreAllMocks();
  mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
});

const enqueue = () =>
  webhookDispatcher.enqueue({
    organizationId: ORG,
    eventType: 'monitor.status_changed',
    eventId: 'e1',
    channelId: CHANNEL,
    render: { kind: 'ntfy', message },
  });
const run = () => processWebhookDelivery({ data: { deliveryId: 'delivery-1' } } as never);
const everythingStored = () => JSON.stringify([[...rows.values()], attempts, queueAdd.mock.calls]);

describe('rendered deliveries', () => {
  it('stores the channel id and message, never URL, headers or secrets', async () => {
    await enqueue();
    const row = rows.get('delivery-1');
    expect(row.metadata).toEqual({
      render: { kind: 'ntfy', message },
      channelId: CHANNEL,
      ruleId: null,
      // About no incident; a row without this is older than the TLP label.
      incidentRefs: {},
    });
    expect(row.url).toBe('https://ntfy.invalid');
    expect(everythingStored()).not.toContain(TOKEN);
  });

  it('builds the request when it sends', async () => {
    await enqueue();
    await run();
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`https://api.example.test/bot${TOKEN}/send`);
    expect(requests[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(requests[0].body)).toEqual({ token: TOKEN, text: 'T' });
    expect(rows.get('delivery-1').status).toBe('delivered');
    expect(everythingStored()).not.toContain(TOKEN);
  });

  it.each([
    ['the channel was deleted', () => (channel = null), /no longer exists/],
    ['the channel was disabled', () => (channel.enabled = false), /disabled/],
    ['the key changed', () => (mutable.LOGTIDE_ENCRYPTION_KEY = randomBytes(32).toString('base64')), /Reconnect/],
    ['the key was removed', () => (mutable.LOGTIDE_ENCRYPTION_KEY = undefined), /Reconnect/],
  ])('closes the delivery for good when %s', async (_label, change, error) => {
    await enqueue();
    change();
    await run();
    const row = rows.get('delivery-1');
    expect(row.status).toBe('dead');
    expect(row.last_error).toMatch(error);
    expect(requests).toHaveLength(0);
    expect(queueAdd).toHaveBeenCalledTimes(1); // the enqueue only, no retry
  });

  it('explains a refusal without keeping the secret the service echoed', async () => {
    respond = () => new Response(`bad token ${TOKEN}`, { status: 400, statusText: 'Bad Request' });
    await enqueue();
    await run();
    expect(rows.get('delivery-1').status).toBe('dead');
    expect(rows.get('delivery-1').last_error).toContain('chat not found');
    expect(attempts[0].responseExcerpt).toBeNull();
    expect(everythingStored()).not.toContain(TOKEN);
  });

  it('retries a server error and keeps the secret out of network errors', async () => {
    __setSafeFetchImpl(async (url) => {
      throw new Error(`connect failed for ${url}`);
    });
    await enqueue();
    await run();
    expect(rows.get('delivery-1').status).toBe('failed');
    expect(rows.get('delivery-1').last_error).toBe('Could not reach api.example.test');
    expect(everythingStored()).not.toContain(TOKEN);
  });

  it('does not follow a redirect with the secret', async () => {
    respond = () => new Response(null, { status: 302, headers: { location: 'https://evil.example.test/' } });
    await enqueue();
    await run();
    expect(requests).toHaveLength(1);
    expect(rows.get('delivery-1').status).toBe('dead');
    expect(rows.get('delivery-1').last_error).toMatch(/redirect/);
  });

  it('sends what a hook left of the message, so it can still redact it', async () => {
    vi.spyOn(hooks, 'hasHandlers').mockImplementation((name) => name === 'beforeWebhookDispatch');
    vi.spyOn(hooks, 'run').mockImplementation(async (_name, context: any) => {
      context.body.title = '[redacted]';
    });
    await enqueue();
    await run();
    expect(JSON.parse(requests[0].body)).toEqual({ token: TOKEN, text: '[redacted]' });
  });

  it('retries when the channel cannot be read, without keeping the database error', async () => {
    await enqueue();
    vi.mocked(notificationChannelsService.getChannel).mockRejectedValueOnce(new Error('Connection terminated: host=db'));
    await run();
    const row = rows.get('delivery-1');
    expect(row).toMatchObject({ status: 'failed', attempt_count: 1, last_error: 'Could not read the destination' });
    expect(queueAdd).toHaveBeenCalledTimes(2);
    expect(everythingStored()).not.toContain('host=db');
    await run();
    expect(row.status).toBe('delivered');
  });

  it('uses its own queue, which a worker of the previous version does not read', async () => {
    respond = () => new Response('x', { status: 500 });
    await enqueue();
    await run();
    await webhookDispatcher.enqueueExisting('delivery-1');
    expect(queueAdd.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      'webhook-delivery-rendered',
      'webhook-delivery-rendered',
      'webhook-delivery-rendered',
    ]);
  });

  it('keeps finished requests on the old queue', async () => {
    await webhookDispatcher.enqueue({ organizationId: ORG, eventType: 'x', url: 'https://example.test/h', payload: {} });
    expect((queueAdd.mock.calls as unknown[][])[0][0]).toBe('webhook-delivery');
  });

  it.each([
    ['resolve', 'trigger'],
    ['trigger', 'resolve'],
  ] as const)('queuing a %s retires a %s still waiting for its channel', async (action, opposite) => {
    const supersede = vi.spyOn(webhookDeliveryService, 'supersedeRendered').mockResolvedValue(1);
    await notifyMessagingTargets([{ channelId: CHANNEL, name: 'n', kind: 'ntfy' }], {
      organizationId: ORG,
      eventType: 'monitor.status_changed',
      eventKey: 'k',
      message: { ...message, action },
    });
    expect(supersede).toHaveBeenCalledWith(ORG, CHANNEL, 'monitor:1', opposite, `superseded by ${action}`);
    expect(rows.get('delivery-1').metadata.render.message.occurredAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('gives the hooks nothing secret', async () => {
    const seen: unknown[] = [];
    vi.spyOn(hooks, 'hasHandlers').mockReturnValue(true);
    vi.spyOn(hooks, 'run').mockImplementation(async (_name, context) => {
      seen.push(JSON.parse(JSON.stringify(context)));
    });
    vi.spyOn(hooks, 'runAfter').mockImplementation(async (_name, context) => {
      seen.push(context);
    });
    await enqueue();
    await run();
    expect(seen).toHaveLength(2);
    expect(JSON.stringify(seen)).not.toContain(TOKEN);
    expect(seen[0]).toMatchObject({ targetHost: 'api.example.test', channelId: CHANNEL });
  });
});
