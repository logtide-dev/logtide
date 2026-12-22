import type { FastifyInstance, FastifyRequest } from 'fastify';

/** Query parameters that carry what a person typed in a search box. */
const SEARCH_PARAMS = new Set(['q', 'search']);

/** `url` with the values of the search parameters replaced, everything else as it was. */
export function redactUrl(url: string): string {
  const at = url.indexOf('?');
  if (at === -1) return url;
  const query = url
    .slice(at + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1 || eq === pair.length - 1) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name);
      } catch {
        // A broken escape is no search parameter.
      }
      return SEARCH_PARAMS.has(name) ? `${pair.slice(0, eq)}=[redacted]` : pair;
    })
    .join('&');
  return `${url.slice(0, at + 1)}${query}`;
}

/** Logger options of the server: the request line of pino, without the search text. */
export const requestLogger = {
  serializers: {
    req(request: FastifyRequest) {
      return {
        method: request.method,
        url: redactUrl(request.url),
        host: request.host,
        remoteAddress: request.ip,
        remotePort: request.socket?.remotePort,
      };
    },
  },
};

/**
 * Rewrites the address once the query is parsed (`request.query` keeps what was
 * sent), so that nothing after it, self-monitoring included, sees the search
 * text. Register before every other onRequest hook.
 */
export function redactSearchText(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', async (request) => {
    if (request.raw.url) request.raw.url = redactUrl(request.raw.url);
  });
}
