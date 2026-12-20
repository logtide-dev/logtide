/**
 * Monitor serialization for API responses.
 *
 * HTTP header values of a monitor can carry credentials (Authorization, API
 * keys, cookies). Members never see any header value; owners and admins see
 * plain headers but not the secret-looking ones. A masked value sent back on
 * update keeps the stored one. The checker reads monitors straight from the
 * service and never goes through this module.
 */

import type { HttpConfig, Monitor } from './types.js';

export const HEADER_MASK = '********';

const SECRET_HEADER_PATTERN = /auth|token|key|secret|password|cookie|session/i;

export class MonitorHeaderSecretError extends Error {}

function maskHeaders(headers: Record<string, string>, isAdmin: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = !isAdmin || SECRET_HEADER_PATTERN.test(name) ? HEADER_MASK : value;
  }
  return out;
}

export function serializeMonitor(monitor: Monitor, opts: { isAdmin: boolean }): Monitor {
  const http = monitor.httpConfig;
  if (!http?.headers) return monitor;
  return { ...monitor, httpConfig: { ...http, headers: maskHeaders(http.headers, opts.isAdmin) } };
}

export function serializeMonitors(monitors: Monitor[], opts: { isAdmin: boolean }): Monitor[] {
  return monitors.map((m) => serializeMonitor(m, opts));
}

function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Replace masked header values of an incoming httpConfig with the stored ones.
 * A masked value with nothing stored under that name is dropped, so the
 * literal mask is never sent as a header. Stored secrets only follow the
 * origin they were saved for: when the target moves to another origin the
 * caller must retype them (MonitorHeaderSecretError).
 */
export function mergeHeaderSecrets<T extends HttpConfig>(
  incoming: T | null | undefined,
  stored: { httpConfig: HttpConfig | null; target: string | null } | null,
  nextTarget: string | null | undefined,
): T | null | undefined {
  if (!incoming?.headers) return incoming;
  const previous = stored?.httpConfig?.headers ?? {};
  const restorable = stored !== null && sameOrigin(stored.target, nextTarget ?? stored.target);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value !== HEADER_MASK) {
      headers[name] = value;
      continue;
    }
    const kept = previous[name];
    if (typeof kept !== 'string') continue;
    if (!restorable) {
      throw new MonitorHeaderSecretError('Retype the hidden header values when the target changes host');
    }
    headers[name] = kept;
  }
  return { ...incoming, headers };
}
