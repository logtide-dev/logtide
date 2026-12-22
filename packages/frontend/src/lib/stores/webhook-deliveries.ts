import { writable, get } from 'svelte/store';
import type { WebhookDelivery, WebhookDeliveryStatus } from '@logtide/shared';
import {
  listWebhookDeliveries,
  replayWebhookDelivery,
} from '$lib/api/webhook-deliveries';

export const DELIVERIES_PAGE_SIZE = 50;

export interface WebhookDeliveriesState {
  deliveries: WebhookDelivery[];
  loading: boolean;
  error: string | null;
  statusFilter: WebhookDeliveryStatus | '';
  /** Destination id, empty for all. */
  channelFilter: string;
  /** 1-based page number. */
  page: number;
  pageSize: number;
  /** True when at least one more row exists after the current page. */
  hasMore: boolean;
}

const initialState: WebhookDeliveriesState = {
  deliveries: [],
  loading: false,
  error: null,
  statusFilter: '',
  channelFilter: '',
  page: 1,
  pageSize: DELIVERIES_PAGE_SIZE,
  hasMore: false,
};

function createWebhookDeliveriesStore() {
  const store = writable<WebhookDeliveriesState>(initialState);
  const { subscribe, update } = store;

  // Only the answer of the newest request is applied.
  let latest = 0;

  // Asks for one extra row so "has another page" is known without a count call.
  async function fetchPage(
    organizationId: string,
    status: WebhookDeliveryStatus | undefined,
    page: number,
    pageSize: number,
    channelId: string
  ) {
    const rows = await listWebhookDeliveries({
      organizationId,
      status,
      channelId: channelId || undefined,
      limit: pageSize + 1,
      offset: (page - 1) * pageSize,
    });
    return { deliveries: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
  }

  return {
    subscribe,

    /** `silent` reloads without the loading state and keeps the rows on screen when it fails. */
    async load(
      organizationId: string,
      status?: WebhookDeliveryStatus,
      page = 1,
      opts: { silent?: boolean; channelId?: string } = {}
    ) {
      const { pageSize, loading, channelFilter } = get(store);
      // A reload that does not say keeps the destination filter.
      const channelId = opts.channelId ?? channelFilter;
      // A tick must not supersede a full load in flight.
      if (opts.silent && loading) return;
      const request = ++latest;
      if (!opts.silent) {
        update((s) => ({
          ...s,
          loading: true,
          error: null,
          statusFilter: status ?? '',
          channelFilter: channelId,
          page,
        }));
      }

      try {
        const result = await fetchPage(organizationId, status, page, pageSize, channelId);
        if (request !== latest) return;
        update((s) => ({ ...s, ...result, loading: false, error: null }));
      } catch (error) {
        if (opts.silent || request !== latest) return;
        const errorMessage = error instanceof Error ? error.message : 'Failed to load deliveries';
        update((s) => ({ ...s, deliveries: [], hasMore: false, loading: false, error: errorMessage }));
      }
    },

    async setPage(organizationId: string, page: number) {
      const status = get(store).statusFilter || undefined;
      await this.load(organizationId, status, Math.max(1, page));
    },

    async replay(organizationId: string, id: string) {
      let request: number | undefined;
      try {
        await replayWebhookDelivery(id);
        const { statusFilter, channelFilter, page, pageSize } = get(store);
        request = ++latest;
        const result = await fetchPage(organizationId, statusFilter || undefined, page, pageSize, channelFilter);
        if (request !== latest) return;
        update((s) => ({ ...s, ...result, loading: false }));
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Failed to replay delivery';
        // A newer load owns the loading state.
        const current = request === undefined || request === latest;
        update((s) => ({ ...s, error: errorMessage, loading: current ? false : s.loading }));
        throw error;
      }
    },
  };
}

export const webhookDeliveriesStore = createWebhookDeliveriesStore();
