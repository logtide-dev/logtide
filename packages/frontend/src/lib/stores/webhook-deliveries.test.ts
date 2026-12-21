import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

const api = vi.hoisted(() => ({ listWebhookDeliveries: vi.fn(), replayWebhookDelivery: vi.fn() }));
vi.mock('$lib/api/webhook-deliveries', () => api);

import { webhookDeliveriesStore as store } from './webhook-deliveries';

const rows = (id: string) => [{ id }] as never[];

beforeEach(() => api.listWebhookDeliveries.mockReset());

describe('webhook deliveries store', () => {
  it('drops a slow older answer', async () => {
    let slow!: (v: unknown) => void;
    api.listWebhookDeliveries.mockReturnValueOnce(new Promise((r) => (slow = r)));
    api.listWebhookDeliveries.mockResolvedValueOnce(rows('new'));
    const first = store.load('org-1');
    await store.load('org-1', 'dead');
    slow(rows('old'));
    await first;
    expect(get(store).deliveries).toEqual(rows('new'));
    expect(get(store).loading).toBe(false);
  });

  it('a quiet reload does not supersede a full load in flight', async () => {
    let slow!: (v: unknown) => void;
    api.listWebhookDeliveries.mockReturnValueOnce(new Promise((r) => (slow = r)));
    const first = store.load('org-1');
    await store.load('org-1', undefined, 1, { silent: true });
    expect(api.listWebhookDeliveries).toHaveBeenCalledTimes(1);
    slow(rows('full'));
    await first;
    expect(get(store).deliveries).toEqual(rows('full'));
  });

  it('a good quiet reload clears an earlier error', async () => {
    api.listWebhookDeliveries.mockRejectedValueOnce(new Error('boom'));
    await store.load('org-1');
    expect(get(store).error).toBe('boom');
    api.listWebhookDeliveries.mockResolvedValueOnce(rows('a'));
    await store.load('org-1', undefined, 1, { silent: true });
    expect(get(store).error).toBeNull();
  });
});
