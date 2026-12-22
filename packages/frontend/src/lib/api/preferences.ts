import { getApiBaseUrl } from '$lib/config';

export interface AccountPreferences {
  timeZone: string | null;
  hour12: boolean | null;
  theme: 'light' | 'dark' | 'system' | null;
}

export type PreferencesPatch = { [K in keyof AccountPreferences]?: NonNullable<AccountPreferences[K]> };

async function request(token: string, init: RequestInit = {}): Promise<AccountPreferences> {
  const response = await fetch(`${getApiBaseUrl()}/auth/me/preferences`, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) throw new Error(`Preferences request failed (${response.status})`);
  return (await response.json()).preferences;
}

export const preferencesAPI = {
  get: (token: string) => request(token),
  patch: (token: string, body: PreferencesPatch) =>
    request(token, { method: 'PATCH', body: JSON.stringify(body) }),
};
