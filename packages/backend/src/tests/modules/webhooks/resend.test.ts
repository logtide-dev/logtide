import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../../database/index.js';
import { webhookDeliveriesRoutes } from '../../../modules/webhooks/routes.js';
import { webhookDeliveryService } from '../../../modules/webhooks/service.js';
import { webhookDispatcher } from '../../../modules/webhooks/dispatcher.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { createTestContext } from '../../helpers/factories.js';

vi.mock('../../../modules/webhooks/dispatcher.js', () => ({
  webhookDispatcher: { enqueueExisting: vi.fn().mockResolvedValue(undefined) },
}));

const TOKEN = 'zzTOPSECRETTOKEN0123456789';
const URL_ = `https://hooks.example.com/services/${TOKEN}`;

describe('delivery detail and resend', () => {
  let app: FastifyInstance;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let token: string;
  let channelId: string;

  const call = (method: 'GET' | 'POST', url: string) =>
    app.inject({ method, url: `/api/v1/webhooks/deliveries${url}`, headers: { authorization: `Bearer ${token}` } });

  async function make(extra: Record<string, unknown> = {}) {
    return webhookDeliveryService.createDelivery({
      organizationId: ctx.organization.id,
      eventType: 'alert',
      eventId: `evt-${crypto.randomUUID()}`,
      url: URL_,
      maxAttempts: 3,
      metadata: {
        channelId,
        payload: { type: 'alert' },
        signingSecret: 'whsec_topsecret',
        headers: { Authorization: 'Bearer header-secret-value' },
        ...extra,
      },
    });
  }

  beforeAll(async () => {
    app = Fastify();
    await app.register(webhookDeliveriesRoutes, { prefix: '/api/v1/webhooks' });
    await app.ready();
  });
  afterAll(async () => app.close());

  beforeEach(async () => {
    vi.mocked(webhookDispatcher.enqueueExisting).mockClear();
    await db.deleteFrom('webhook_delivery_attempts').execute();
    await db.deleteFrom('webhook_deliveries').execute();
    ctx = await createTestContext();
    token = crypto.randomBytes(32).toString('hex');
    await db
      .insertInto('sessions')
      .values({ user_id: ctx.user.id, token, expires_at: new Date(Date.now() + 86_400_000) })
      .execute();
    const channel = await notificationChannelsService.createChannel(ctx.organization.id, {
      name: 'hook',
      type: 'webhook',
      config: { url: URL_ },
    });
    channelId = channel.id;
  });

  it('never returns a secret in the list or the detail, not even to an owner', async () => {
    const delivery = await make();
    await webhookDeliveryService.recordAttempt(
      delivery.id,
      {
        attemptNumber: 1,
        statusCode: 400,
        responseExcerpt: `you sent Bearer header-secret-value to /services/${TOKEN}`,
        error: `could not post to ${URL_}`,
      },
      10
    );
    await webhookDeliveryService.markDead(delivery.id, 1, `whsec_topsecret refused by ${URL_}`);

    for (const url of [`?organizationId=${ctx.organization.id}`, `/${delivery.id}`]) {
      const res = await call('GET', url);
      expect(res.statusCode).toBe(200);
      expect(res.payload).not.toContain(TOKEN);
      expect(res.payload).not.toContain('header-secret-value');
      expect(res.payload).not.toContain('whsec_topsecret');
    }
  });

  it('filters the list by destination', async () => {
    await make();
    await make({ channelId: crypto.randomUUID() });

    const res = await call('GET', `?organizationId=${ctx.organization.id}&channelId=${channelId}`);

    expect(res.json().deliveries).toHaveLength(1);
  });

  it('answers 404 to a malformed id', async () => {
    expect((await call('GET', '/not-an-id')).statusCode).toBe(404);
    expect((await call('POST', '/not-an-id/replay')).statusCode).toBe(404);
  });

  it('sends a delivered message again as a new delivery, once at a time', async () => {
    const delivery = await make();
    await webhookDeliveryService.markDelivered(delivery.id);

    const res = await call('POST', `/${delivery.id}/replay`);

    expect(res.statusCode).toBe(200);
    const copy = res.json().delivery;
    expect(copy.id).not.toBe(delivery.id);
    expect(copy.status).toBe('pending');
    expect(res.payload).not.toContain(TOKEN);
    expect(webhookDispatcher.enqueueExisting).toHaveBeenCalledWith(copy.id);
    const stored = await webhookDeliveryService.getDelivery(copy.id);
    expect(stored?.url).toBe(URL_);
    expect(stored?.metadata).toMatchObject({ resentFrom: delivery.id, signingSecret: 'whsec_topsecret' });
    expect((await webhookDeliveryService.getDelivery(delivery.id))?.status).toBe('delivered');

    expect((await call('POST', `/${delivery.id}/replay`)).statusCode).toBe(409);
  });

  it('refuses to send again when the destination is gone, disabled or changed', async () => {
    const delivery = await make();
    await webhookDeliveryService.markDelivered(delivery.id);
    const update = (values: Record<string, unknown>) =>
      db.updateTable('notification_channels').set(values).where('id', '=', channelId).execute();

    await update({ enabled: false });
    expect((await call('POST', `/${delivery.id}/replay`)).statusCode).toBe(409);
    await update({ enabled: true, config: { url: 'https://hooks.example.com/services/another' } });
    expect((await call('POST', `/${delivery.id}/replay`)).statusCode).toBe(409);
    await db.deleteFrom('notification_channels').where('id', '=', channelId).execute();
    expect((await call('POST', `/${delivery.id}/replay`)).statusCode).toBe(409);
    expect(webhookDispatcher.enqueueExisting).not.toHaveBeenCalled();
  });
});
