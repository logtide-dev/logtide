/**
 * Monitor serialization for API responses.
 *
 * HTTP header values of a monitor can carry credentials (Authorization, API
 * keys, cookies). Members never see any header value; owners and admins see
 * plain headers but not the secret-looking ones. A masked value sent back on
 * update keeps the stored one while the target and body check stay the same. The checker reads monitors straight from the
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

function sameTarget(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a.trim() === b.trim();
  }
}

function sameAssertion(a: HttpConfig['bodyAssertion'], b: HttpConfig['bodyAssertion']): boolean {
  if (!a || !b) return !a && !b;
  // Compared field by field: stored jsonb does not keep key order.
  const text = (x: NonNullable<HttpConfig['bodyAssertion']>) => (x.type === 'contains' ? x.value : x.pattern);
  return a.type === b.type && text(a) === text(b);
}

function hasSecretHeaders(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  return Object.entries(headers).some(([name, value]) => SECRET_HEADER_PATTERN.test(name) && !!value);
}

const RETYPE_MESSAGE = 'Retype the hidden header values when the target or the body check changes';

/**
 * Resolve the header values of an update against the stored monitor.
 *
 * A masked value keeps the stored one, and a masked value with nothing stored
 * under that name is dropped, so the literal mask is never sent as a header.
 * Stored secrets only follow the exact target and body check they were saved
 * with: when the target URL changes (host or path) or a new body check is set,
 * the caller must retype them (MonitorHeaderSecretError). Otherwise an echoing
 * endpoint plus a contains/regex check could reveal a secret bit by bit.
 *
 * `incoming === undefined` means the request leaves httpConfig as stored: a
 * target change is then refused while secret-looking headers are stored.
 */
export function mergeHeaderSecrets<T extends HttpConfig>(
  incoming: T | null | undefined,
  stored: { httpConfig: HttpConfig | null; target: string | null } | null,
  nextTarget: string | null | undefined,
): T | null | undefined {
  const targetChanged = stored !== null && nextTarget !== undefined && !sameTarget(stored.target, nextTarget);

  if (incoming === undefined) {
    if (targetChanged && hasSecretHeaders(stored?.httpConfig?.headers)) {
      throw new MonitorHeaderSecretError(RETYPE_MESSAGE);
    }
    return incoming;
  }
  if (!incoming?.headers) return incoming;

  const assertionChanged =
    stored !== null &&
    incoming.bodyAssertion !== undefined &&
    !sameAssertion(incoming.bodyAssertion, stored.httpConfig?.bodyAssertion);
  const previous = stored?.httpConfig?.headers ?? {};
  const restorable = stored !== null && !targetChanged && !assertionChanged;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value !== HEADER_MASK) {
      headers[name] = value;
      continue;
    }
    const kept = previous[name];
    if (typeof kept !== 'string') continue;
    if (!restorable) throw new MonitorHeaderSecretError(RETYPE_MESSAGE);
    headers[name] = kept;
  }
  return { ...incoming, headers };
}
