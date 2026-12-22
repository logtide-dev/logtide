import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { __setSafeFetchImpl } from '../../utils/ssrf-guard.js';

export interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface LocalServer {
  origin: string;
  seen: Seen[];
  close(): Promise<void>;
}

/**
 * A real server on a port of its own, so two of them are two origins.
 * `/r?status=307&to=URL` redirects; any other path answers 200.
 */
export async function startServer(): Promise<LocalServer> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://local');
      seen.push({ method: req.method!, path: url.pathname, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (url.pathname === '/r') {
        res.writeHead(Number(url.searchParams.get('status')), { location: url.searchParams.get('to')! });
        res.end();
      } else {
        res.end('ok');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export const redirectUrl = (from: LocalServer, status: number, to: string): string =>
  `${from.origin}/r?status=${status}&to=${encodeURIComponent(to)}`;

/**
 * Ports 80 and 443 cannot be taken in a test, nor TLS served. This sends the
 * requests for each origin to a real local server, everything else untouched.
 */
export function serveOrigins(origins: Record<string, LocalServer>): void {
  __setSafeFetchImpl((url, init) => {
    const { origin, pathname, search } = new URL(url);
    const server = origins[origin];
    if (!server) throw new Error(`No test server for ${origin}`);
    return (undiciFetch as unknown as (u: string, i: unknown) => Promise<Response>)(
      `${server.origin}${pathname}${search}`,
      init,
    );
  });
}
