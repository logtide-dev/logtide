/**
 * The channels with encrypted secrets, through the API, the database and the
 * delivery worker. The services are fake.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import crypto, { randomBytes } from 'node:crypto';
import { sql } from 'kysely';

const { queueAdd } = vi.hoisted(() => ({ queueAdd: vi.fn(async () => undefined) }));
vi.mock('../../../queue/connection.js', () => ({
  createQueue: () => ({ add: queueAdd }),
}));
vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { db } from '../../../database/index.js';
import { config } from '../../../config/index.js';
import { contextPlugin } from '../../../context/index.js';
import { notificationChannelsRoutes } from '../../../modules/notification-channels/routes.js';
import { webhookDeliveriesRoutes } from '../../../modules/webhooks/routes.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { notifyMessagingTargets } from '../../../modules/notification-channels/dispatch.js';
import { toDeliveryTargets } from '../../../modules/notification-channels/resolver.js';
import { jsmTestTiming } from '../../../modules/notification-channels/providers/messaging-channel-provider.js';
import { processWebhookDelivery } from '../../../queue/jobs/webhook-delivery.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { createTestContext } from '../../helpers/factories.js';

const mutable = config as { LOGTIDE_ENCRYPTION_KEY?: string };
const newKey = () => randomBytes(32).toString('base64');

// Recognizable values: none of them may show up anywhere but the fake network.
const TELEGRAM_TOKEN = '123456:SEGRETOtelegram_abcdefghij';
const PUSHOVER_USER = 'SEGRETOuser'.padEnd(30, 'x');
const PUSHOVER_APP = 'SEGRETOapp'.padEnd(30, 'x');
const NTFY_TOKEN = 'tk_SEGRETOntfy0000000000';
const JSM_KEY = 'SEGRETOjsm-1111-2222-3333';
const SECRETS = [TELEGRAM_TOKEN, PUSHOVER_USER, PUSHOVER_APP, NTFY_TOKEN, JSM_KEY];

const INPUTS = {
  telegram: { botToken: TELEGRAM_TOKEN, chatId: '-1001' },
  pushover: { userKey: PUSHOVER_USER, appToken: PUSHOVER_APP },
  ntfy: { serverUrl: 'https://ntfy.example.test', topic: 'ops', token: NTFY_TOKEN },
  jsm: { apiKey: JSM_KEY },
} as const;
type Type = keyof typeof INPUTS;
const TYPES = Object.keys(INPUTS) as Type[];

let app: FastifyInstance;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let token: string;
let requests: { url: string; headers: Record<string, string>; body: string }[];
let respond: (url: string) => Response;
let logged: string[];

beforeAll(async () => {
  app = Fastify();
  await app.register(contextPlugin);
  await app.register(notificationChannelsRoutes, { prefix: '/api/v1/notification-channels' });
  await app.register(webhookDeliveriesRoutes, { prefix: '/api/v1/webhooks' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

async function sessionFor(userId: string): Promise<string> {
  const value = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token: value, expires_at: new Date(Date.now() + 3600_000) })
    .execute();
  return value;
}

beforeEach(async () => {
  mutable.LOGTIDE_ENCRYPTION_KEY = newKey();
  jsmTestTiming.closeAfterMs = 0;
  ctx = await createTestContext();
  token = await sessionFor(ctx.user.id);
  requests = [];
  respond = () => new Response('{}', { status: 200 });
  queueAdd.mockClear();
  logged = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '));
    });
  }
  __setSafeFetchImpl(async (url, init) => {
    requests.push({ url: String(url), headers: init.headers as Record<string, string>, body: init.body as string });
    return respond(String(url));
  });
});

afterEach(() => {
  __setSafeFetchImpl(null);
  vi.restoreAllMocks();
  mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
});

function api(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: object, as = token) {
  return app.inject({
    method,
    url: `/api/v1/notification-channels${path}${path.includes('?') ? '&' : '?'}organizationId=${ctx.organization.id}`,
    headers: { authorization: `Bearer ${as}` },
    ...(payload ? { payload } : {}),
  });
}

async function create(type: Type, config: object = INPUTS[type], name: string = type) {
  const res = await api('POST', '', { name, type, config });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().channel;
}

const storedConfig = async (id: string) =>
  (await db.selectFrom('notification_channels').select('config').where('id', '=', id).executeTakeFirstOrThrow())
    .config as unknown as Record<string, string>;

/** Every row of the tables a channel or a delivery touches, as one string. */
async function database(): Promise<string> {
  const tables = ['notification_channels', 'webhook_deliveries', 'webhook_delivery_attempts', 'audit_log'];
  const dumps = await Promise.all(
    tables.map(async (table) => {
      const result = await sql<{ row: string }>`SELECT to_jsonb(t)::text AS row FROM ${sql.table(table)} t`.execute(db);
      return result.rows.map((r) => r.row).join('\n');
    })
  );
  return dumps.join('\n');
}

const expectNoSecretIn = (text: string) => {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
};

async function deliverToAll(channelIds: string[], key = 'event-1') {
  const channels = await notificationChannelsService.getEnabledChannelsByIds(channelIds, ctx.organization.id);
  await notifyMessagingTargets(toDeliveryTargets(channels).messaging, {
    organizationId: ctx.organization.id,
    eventType: 'monitor.status_changed',
    eventKey: key,
    message: { title: 'T', body: 'B', action: 'trigger', dedupKey: key },
  });
}

async function runDeliveries() {
  const rows = await db
    .selectFrom('webhook_deliveries')
    .select('id')
    .where('organization_id', '=', ctx.organization.id)
    .where('status', '=', 'pending')
    .execute();
  for (const row of rows) await processWebhookDelivery({ data: { deliveryId: row.id } } as never);
}

const deliveries = () =>
  db.selectFrom('webhook_deliveries').selectAll().where('organization_id', '=', ctx.organization.id).execute();

describe('channels with encrypted secrets', () => {
  it('keeps every secret out of the database, queue, delivery log, logs and API', async () => {
    const answers: string[] = [];
    const ids: string[] = [];
    for (const type of TYPES) {
      const channel = await create(type);
      expect(channel.secretState).toBe('encrypted');
      ids.push(channel.id);
    }
    const stored = await storedConfig(ids[0]);
    expect(stored.botToken).toMatch(/^v1:/);
    expect(stored.chatId).toBe('-1001');

    // Test buttons, saved and unsaved, against services that echo what they got.
    respond = (url) => new Response(`refused ${url} ${JSON.stringify(requests.at(-1))}`, { status: 400 });
    for (const [index, type] of TYPES.entries()) {
      answers.push((await api('POST', `/${ids[index]}/test`, { organizationId: ctx.organization.id })).body);
      const unsaved = await api('POST', '/test', {
        organizationId: ctx.organization.id,
        channelId: ids[index],
        type,
        config: type === 'telegram' ? { chatId: '-1002' } : type === 'ntfy' ? { serverUrl: 'https://ntfy.example.test', topic: 'ops' } : {},
      });
      expect(unsaved.statusCode, unsaved.body).toBe(200);
      answers.push(unsaved.body);
    }
    // The stored secret reached the service.
    expect(requests.some((r) => r.url.includes(TELEGRAM_TOKEN))).toBe(true);
    expect(requests.some((r) => r.headers.Authorization === `GenieKey ${JSM_KEY}`)).toBe(true);

    // Queued deliveries, refused and then delivered.
    await deliverToAll(ids);
    const jsm = await notificationChannelsService.getChannel(ids[3], ctx.organization.id);
    const { notifyOnCallTargets } = await import('../../../modules/notification-channels/dispatch.js');
    await notifyOnCallTargets(toDeliveryTargets([jsm!]).onCall, {
      organizationId: ctx.organization.id,
      action: 'trigger',
      dedupKey: 'monitor:1',
      eventType: 'monitor.status_changed',
      summary: 'Down',
    });
    await runDeliveries();
    expect(await deliveries()).toHaveLength(4);
    expect((await deliveries()).every((d) => d.status === 'dead')).toBe(true);

    for (const id of ids) answers.push((await api('GET', `/${id}`)).body);
    answers.push((await api('GET', '')).body);
    const log = await app.inject({
      method: 'GET',
      url: `/api/v1/webhooks/deliveries?organizationId=${ctx.organization.id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(log.json().deliveries).toHaveLength(4);
    answers.push(log.body);

    expectNoSecretIn(answers.join('\n'));
    expectNoSecretIn(await database());
    expectNoSecretIn(JSON.stringify(queueAdd.mock.calls));
    expectNoSecretIn(logged.join('\n'));
    // Not even the encrypted form leaves the server.
    expect(answers.join('\n')).not.toContain('v1:');
  });

  it('keeps stored secrets on edit and hides the ntfy destination from members', async () => {
    const channel = await create('ntfy');
    expect(channel.config).toEqual({ serverUrl: 'https://ntfy.example.test', topic: 'ops', token: '********' });

    const edit = await api('PUT', `/${channel.id}`, {
      config: { serverUrl: 'https://ntfy.example.test', topic: 'ops-2', token: '********' },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    await deliverToAll([channel.id]);
    await runDeliveries();
    expect(requests[0].headers.Authorization).toBe(`Bearer ${NTFY_TOKEN}`);

    // The token does not follow a new server.
    const moved = await api('PUT', `/${channel.id}`, {
      config: { serverUrl: 'https://other.example.test', topic: 'ops' },
    });
    expect(moved.statusCode).toBe(400);
    expect(moved.json().error).toContain('access token again');
    const removed = await api('PUT', `/${channel.id}`, {
      config: { serverUrl: 'https://other.example.test', topic: 'ops', token: null },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(await storedConfig(channel.id)).toEqual({ serverUrl: 'https://other.example.test', topic: 'ops' });
    expect(removed.json().channel.secretState).toBe('none');

    const member = await db
      .insertInto('users')
      .values({ email: `member-${Date.now()}@example.com`, name: 'M', password_hash: 'x' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('organization_members')
      .values({ organization_id: ctx.organization.id, user_id: member.id, role: 'member' })
      .execute();
    const seen = await api('GET', `/${channel.id}`, undefined, await sessionFor(member.id));
    expect(seen.json().channel.config).toEqual({ serverUrl: 'https://other.example.test/...', topic: '********' });
  });

  it('refuses a stored secret sent back by a client', async () => {
    const channel = await create('jsm');
    const sealed = (await storedConfig(channel.id)).apiKey;
    const res = await api('POST', '', { name: 'copy', type: 'jsm', config: { apiKey: sealed } });
    expect(res.statusCode).toBe(400);
  });

  it('after a key change only the affected channel asks to reconnect', async () => {
    const old = await create('telegram');
    mutable.LOGTIDE_ENCRYPTION_KEY = newKey();
    const fresh = await create('pushover');

    const list = (await api('GET', '')).json();
    expect(list.encryptionAvailable).toBe(true);
    const states = Object.fromEntries(list.channels.map((c: any) => [c.name, c.secretState]));
    expect(states).toEqual({ telegram: 'reconnect', pushover: 'encrypted' });

    await deliverToAll([old.id, fresh.id]);
    await runDeliveries();
    const byChannel = new Map((await deliveries()).map((d) => [(d.metadata as any).channelId, d]));
    expect(byChannel.get(old.id)).toMatchObject({ status: 'dead', attempt_count: 0 });
    expect(byChannel.get(old.id)!.last_error).toContain('Reconnect');
    expect(byChannel.get(fresh.id)!.status).toBe('delivered');

    const tested = await api('POST', `/${old.id}/test`, { organizationId: ctx.organization.id });
    expect(tested.json().result.error).toContain('Reconnect');
    const blank = await api('PUT', `/${old.id}`, { config: { chatId: '-1001' } });
    expect(blank.statusCode).toBe(400);
    expect(blank.json().error).toContain('Reconnect');
    // Renaming still works, and typing the token again repairs it.
    expect((await api('PUT', `/${old.id}`, { name: 'renamed' })).statusCode).toBe(200);
    const repaired = await api('PUT', `/${old.id}`, { config: { botToken: TELEGRAM_TOKEN, chatId: '-1001' } });
    expect(repaired.json().channel.secretState).toBe('encrypted');
  });

  it('closes queued deliveries of a deleted channel without retrying', async () => {
    const channel = await create('telegram');
    await deliverToAll([channel.id]);
    queueAdd.mockClear();
    expect((await api('DELETE', `/${channel.id}`)).statusCode).toBe(204);
    await runDeliveries();
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: 'dead', attempt_count: 0, next_attempt_at: null });
    expect(requests).toHaveLength(0);
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('without a key stores secrets as given, says so, and encrypts on the next save', async () => {
    mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
    const channel = await create('jsm');
    expect(channel.secretState).toBe('plain');
    expect(channel.config.apiKey).toBe('********');
    expect((await storedConfig(channel.id)).apiKey).toBe(JSM_KEY);
    expect((await api('GET', '')).json().encryptionAvailable).toBe(false);
    await api('POST', `/${channel.id}/test`, { organizationId: ctx.organization.id });
    expect(requests[0].headers.Authorization).toBe(`GenieKey ${JSM_KEY}`);
    // The test alert is closed again with the same alias.
    const alias = JSON.parse(requests[0].body).alias;
    expect(requests[1].url).toContain(`/alerts/${encodeURIComponent(alias)}/close?identifierType=alias`);

    mutable.LOGTIDE_ENCRYPTION_KEY = newKey();
    await api('PUT', `/${channel.id}`, { enabled: false });
    expect((await storedConfig(channel.id)).apiKey).toMatch(/^v1:/);
  });

  it('marks the older channels that hold secrets in clear and leaves them as they are', async () => {
    const hook = await api('POST', '', { name: 'hook', type: 'webhook', config: { url: 'https://example.com/h', auth: { type: 'bearer', token: 'tok' } } });
    const email = await api('POST', '', { name: 'mail', type: 'email', config: { recipients: ['a@example.com'] } });
    expect(hook.json().channel.secretState).toBe('plain');
    expect(email.json().channel.secretState).toBe('none');
    expect((await storedConfig(hook.json().channel.id) as any).auth.token).toBe('tok');
  });

  it('does not read a channel of another organization', async () => {
    const other = await createTestContext();
    const theirs = await notificationChannelsService.createChannel(other.organization.id, {
      name: 'theirs',
      type: 'jsm',
      config: { apiKey: JSM_KEY },
    });
    expect((await api('GET', `/${theirs.id}`)).statusCode).toBe(404);
    expect((await api('POST', `/${theirs.id}/test`, { organizationId: ctx.organization.id })).statusCode).toBe(404);
    await notifyMessagingTargets([{ channelId: theirs.id, name: 'x', kind: 'jsm' }], {
      organizationId: ctx.organization.id,
      eventType: 'monitor.status_changed',
      eventKey: 'x',
      message: { title: 'T', body: 'B', action: 'trigger', dedupKey: 'x' },
    });
    await runDeliveries();
    expect((await deliveries())[0].status).toBe('dead');
    expect(requests).toHaveLength(0);
  });

  it('a rename that overlaps a token change does not bring the old token back', async () => {
    const channel = await create('telegram');
    const rotated = '222222:SEGRETOrotated_abcdefgh';
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const taken = new Promise<void>((resolve) => (locked = resolve));

    // Another request changing the token, not yet committed.
    const rotation = db.transaction().execute(async (trx) => {
      await trx
        .updateTable('notification_channels')
        .set({ config: { botToken: rotated, chatId: '-1001' } })
        .where('id', '=', channel.id)
        .execute();
      locked();
      await held;
    });
    await taken;
    const rename = notificationChannelsService.updateChannel(channel.id, ctx.organization.id, { name: 'renamed' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await Promise.all([rotation, rename]);

    await api('POST', `/${channel.id}/test`, { organizationId: ctx.organization.id });
    expect(requests.at(-1)!.url).toContain(rotated);
  });

  it('a recovery retires the down message still waiting to be retried', async () => {
    const channel = await create('telegram');
    const other = await create('ntfy');
    const targets = toDeliveryTargets(
      await notificationChannelsService.getEnabledChannelsByIds([channel.id, other.id], ctx.organization.id)
    ).messaging;
    const event = (action: 'trigger' | 'resolve', dedupKey: string) => ({
      organizationId: ctx.organization.id,
      eventType: 'monitor.status_changed' as const,
      eventKey: `${dedupKey}:${action}`,
      message: { title: action, body: '', action, dedupKey },
    });
    respond = () => new Response('{}', { status: 500 });
    await notifyMessagingTargets(targets, event('trigger', 'monitor:1'));
    await notifyMessagingTargets(targets, event('trigger', 'monitor:2'));
    const pending = await deliveries();
    for (const row of pending) await processWebhookDelivery({ data: { deliveryId: row.id } } as never);

    await notifyMessagingTargets([targets.find((t) => t.kind === 'telegram')!], event('resolve', 'monitor:1'));

    const state = (await deliveries()).map((d) => {
      const meta = d.metadata as any;
      return `${meta.render.kind} ${meta.render.message.dedupKey} ${meta.render.message.action} ${d.status}`;
    });
    expect(state.sort()).toEqual([
      'ntfy monitor:1 trigger failed',
      'ntfy monitor:2 trigger failed',
      'telegram monitor:1 resolve pending',
      'telegram monitor:1 trigger dead',
      'telegram monitor:2 trigger failed',
    ]);
  });

  it('counts in notifications.max_channels', async () => {
    for (const type of TYPES) await create(type);
    expect(await notificationChannelsService.countChannels(ctx.organization.id)).toBe(4);
  });
});
