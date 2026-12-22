import { getApiBaseUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';

/** USD per million tokens; `minInput` 0 is the base price. */
export interface PriceTier {
  minInput: number;
  input: number;
  output: number;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface ModelPrice {
  /** '' when the calls name no provider. */
  provider: string;
  model: string;
  /** Calls in the last 7 days. */
  calls: number;
  price: { source: 'organization' | 'downloaded' | 'bundled'; validFrom: string; tiers: PriceTier[] } | null;
  /** The organization set a price of its own. */
  custom: boolean;
}

export interface SetPriceInput {
  organizationId: string;
  provider: string;
  model: string;
  validFrom: string;
  tiers: PriceTier[];
}

async function send<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = getAuthToken();
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`);
  }
  return response.json();
}

const base = () => `${getApiBaseUrl()}/ai-prices`;

export const aiPricesAPI = {
  list(organizationId: string): Promise<{ models: ModelPrice[]; downloadEnabled: boolean; seenUnavailable: boolean }> {
    return send(`${base()}?${new URLSearchParams({ organizationId })}`);
  },
  set(input: SetPriceInput): Promise<void> {
    return send(base(), { method: 'PUT', body: JSON.stringify(input) });
  },
  remove(organizationId: string, provider: string, model: string): Promise<void> {
    return send(`${base()}?${new URLSearchParams({ organizationId, provider, model })}`, { method: 'DELETE' });
  },
};
