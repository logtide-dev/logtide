import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../database/index.js';
import { webhookDeliveryService, redactDeliveryForApi } from '../../../modules/webhooks/service.js';
import { createTestContext } from '../../helpers/factories.js';

let organizationId: string;

beforeEach(async () => {
  organizationId = (await createTestContext()).organization.id;
});

const insert = (metadata: Record<string, unknown>, lastError: string | null) =>
  db
    .insertInto('webhook_deliveries')
    .values({
      organization_id: organizationId,
      event_type: 'alert',
      event_id: `event-${Math.random()}`,
      url: 'https://example.com/hook',
      last_error: lastError,
      metadata,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

const list = () => webhookDeliveryService.listDeliveries(organizationId, { limit: 200, offset: 0 });

describe('a page of deliveries', () => {
  it('leaves headers and payloads behind, and the single delivery has them', async () => {
    const { id } = await insert(
      { channelId: 'c', headers: { 'X-Big': 'x'.repeat(4000) }, payload: { text: 'y'.repeat(100_000) } },
      null,
    );
    const [row] = await list();
    expect(row.metadata).toEqual({ channelId: 'c' });
    expect(JSON.stringify(row).length).toBeLessThan(2000);

    const one = await webhookDeliveryService.getDelivery(id);
    expect((one!.metadata as { payload: { text: string } }).payload.text).toHaveLength(100_000);
  });

  it('still scrubs the stored error with the secrets of the headers and payload', async () => {
    await insert(
      { headers: { Authorization: 'Bearer abcdefgh12345678' }, payload: { routing_key: 'routingkey1234567' } },
      'refused abcdefgh12345678 and routingkey1234567',
    );
    const [row] = await list();
    const shown = redactDeliveryForApi(row);
    expect(shown.last_error).toBe('refused *** and ***');
    expect(JSON.stringify(shown)).not.toContain('abcdefgh12345678');
    expect(JSON.stringify(shown)).not.toContain('routingkey1234567');
  });

  it('leaves the error to the single delivery when the headers are too large to read', async () => {
    const headers = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`X-${i}`, 'v'.repeat(4000)]));
    await insert({ headers }, 'something went wrong');
    const [row] = await list();
    expect(row.last_error).toBeNull();
  });
});
