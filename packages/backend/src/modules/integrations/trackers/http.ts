/**
 * The one way the trackers reach the network: https, a fixed list of hosts, a
 * time limit, no redirects (they would carry the credential somewhere else).
 */
import { safeFetch, SsrfBlockedError } from '../../../utils/ssrf-guard.js';
import { TrackerError } from '../types.js';

export const TRACKER_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/** Nothing left this server. */
export class NotSentError extends Error {}
/** The request may have arrived: nobody knows what happened. */
export class NoAnswerError extends Error {}

export interface TrackerResponse {
  status: number;
  /** undefined when the body is not JSON. */
  data: unknown;
  headers: Headers;
}

export async function trackerRequest(
  allowedHosts: readonly string[],
  url: string,
  init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal } = {}
): Promise<TrackerResponse> {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.port || target.username || !allowedHosts.includes(target.hostname)) {
    throw new NotSentError('This address is not allowed');
  }
  if (init.signal?.aborted) throw new NotSentError('There was no time left to send the request');
  const timeout = AbortSignal.timeout(TRACKER_TIMEOUT_MS);
  try {
    const response = await safeFetch(
      target.href,
      {
        method: init.method ?? 'GET',
        headers: {
          'User-Agent': 'LogTide',
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...init.headers,
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal ? AbortSignal.any([timeout, init.signal]) : timeout,
      },
      { allowPrivate: false, followRedirects: false }
    );
    const text = await readText(response);
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    return { status: response.status, data, headers: response.headers };
  } catch (error) {
    // The original message is dropped on purpose: it can quote the request.
    if (error instanceof SsrfBlockedError) throw new NotSentError('The service address could not be reached');
    throw new NoAnswerError('The service did not answer');
  }
}

async function readText(response: Response): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_RESPONSE_BYTES) throw new Error('Response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A message from a service, made safe to show: short, one line, no credential. */
export function cleanDetail(text: unknown, secrets: readonly string[]): string {
  let out = typeof text === 'string' ? text : '';
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[redacted]');
  }
  // eslint-disable-next-line no-control-regex
  return out.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
}

const DEFAULT_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 60 * 60_000;

/** How long a service asked to be left alone, from `Retry-After` when it says. */
export function retryAfterMs(headers: Headers, fallback = DEFAULT_PAUSE_MS): number {
  const value = headers.get('retry-after');
  const wait = value === null ? fallback : /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Math.min(Math.max(Number.isFinite(wait) ? wait : fallback, 1_000), MAX_PAUSE_MS);
}

/** For reads: a request that failed before or during transport. */
export function asTrackerError(error: unknown): TrackerError {
  if (error instanceof TrackerError) return error;
  return new TrackerError(
    'unreachable',
    error instanceof NotSentError || error instanceof NoAnswerError ? error.message : 'Unexpected answer from the service'
  );
}
