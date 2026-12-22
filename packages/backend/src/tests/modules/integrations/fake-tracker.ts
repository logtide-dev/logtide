/** A fake network for the trackers: records every request, never leaves the process. */
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';

export interface SentRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: any;
}

export function fakeNetwork(respond: (req: SentRequest) => Response | Promise<Response>) {
  const requests: SentRequest[] = [];
  __setSafeFetchImpl(async (url, init) => {
    const req: SentRequest = {
      method: String(init.method ?? 'GET'),
      url: String(url),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    requests.push(req);
    return respond(req);
  });
  return requests;
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
