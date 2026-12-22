/** Fetch for the detector and risk score APIs: the error keeps the status and says what was wrong. */
import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';

export class SecurityApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'SecurityApiError';
  }
}

function messageOf(body: { error?: unknown; message?: unknown; details?: unknown } | null, status: number): string {
  if (status === 429) return 'Too many requests. Wait a minute and try again.';
  // A validation error carries every problem as JSON: the first one is enough.
  const issue = Array.isArray(body?.details)
    ? (body.details[0] as { path?: unknown[]; message?: string } | undefined)
    : undefined;
  if (issue?.message) {
    const where = (issue.path ?? []).filter((p) => p !== 'config').join(' ');
    return where ? `${where}: ${issue.message}` : issue.message;
  }
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.message === 'string') return body.message;
  return `HTTP ${status}`;
}

export async function securityRequest<T>(
  method: string,
  path: string,
  options: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
): Promise<T> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const token = getAuthToken();
  const qs = params.toString();
  const response = await fetch(`${getApiUrl()}/api/v1/siem/${path}${qs ? `?${qs}` : ''}`, {
    method,
    headers: {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new SecurityApiError(messageOf(body, response.status), response.status);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}
