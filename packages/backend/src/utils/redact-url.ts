import type { FastifyInstance, FastifyRequest } from 'fastify';

/** Query parameters that carry what a person typed in a search box, or a credential. */
const HIDDEN_PARAMS = new Set(['q', 'search', 'token', 'ticket', 'password']);
/** Credentials of the sign-in routes; elsewhere these names are ordinary filters. */
const SIGN_IN_PARAMS = new Set(['code', 'state']);
/** Routes with a token as a part of the path. */
const PATH_TOKENS = /^(\/api\/v1\/(?:invitations\/token|receivers\/[^/?]+)\/)[^/?]+/;

/** `url` with search text and credentials replaced, everything else as it was. */
export function redactUrl(url: string): string {
  const withoutPathToken = url.replace(PATH_TOKENS, '$1[redacted]');
  const at = withoutPathToken.indexOf('?');
  if (at === -1) return withoutPathToken;
  const signIn = withoutPathToken.startsWith('/api/v1/auth/');
  const query = withoutPathToken
    .slice(at + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1 || eq === pair.length - 1) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name);
      } catch {
        // A broken escape is no parameter of ours.
      }
      const hidden = HIDDEN_PARAMS.has(name) || (signIn && SIGN_IN_PARAMS.has(name));
      return hidden ? `${pair.slice(0, eq)}=[redacted]` : pair;
    })
    .join('&');
  return `${withoutPathToken.slice(0, at + 1)}${query}`;
}

/** Logger options of the server: the request line of pino, without search text and credentials. */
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
 * sent, and path parameters are already read), so that nothing after it,
 * self-monitoring included, sees search text or credentials. Register before
 * every other onRequest hook.
 */
export function redactSearchText(fastify: FastifyInstance): void {
  fastify.addHook('onRequest', async (request) => {
    if (request.raw.url) request.raw.url = redactUrl(request.raw.url);
  });
}
