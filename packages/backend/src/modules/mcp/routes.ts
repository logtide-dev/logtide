import type { FastifyPluginAsync } from 'fastify';
import { context, type Actor, type RequestContext } from '@logtide/shared/context';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { resolveMcpCredential } from './access-context.js';
import { buildMcpServer } from './server.js';

const METHOD_NOT_ALLOWED = {
  error: 'Method Not Allowed',
  message: 'This MCP endpoint is stateless: use POST with a JSON-RPC body.',
};

export const mcpRoutes: FastifyPluginAsync = async (fastify) => {
  // The global auth plugin skips /mcp: this route authenticates itself, with
  // the same credentials plus access tokens, and returns before any MCP handling.
  fastify.post('/mcp', async (request, reply) => {
    const auth = await resolveMcpCredential({
      apiKeyHeader: request.headers['x-api-key'] as string | undefined,
      authorizationHeader: request.headers.authorization,
      origin: request.headers.origin,
      ip: request.ip,
    });
    if (!auth.ok) {
      if (auth.status === 401) reply.header('WWW-Authenticate', 'Bearer');
      return reply.code(auth.status).send({
        error: auth.status === 401 ? 'Unauthorized' : 'Forbidden',
        message: auth.message,
      });
    }

    // The SDK runs a JSON-RPC batch concurrently while the rate limiter counts one request.
    if (Array.isArray(request.body) && request.body.length > 1) {
      return reply.code(400).send({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Batch requests are not supported' },
        id: null,
      });
    }

    // Stateless: a fresh server and transport per request, closed when the response ends.
    const actor: Actor =
      auth.context.credential === 'api_key'
        ? { type: 'apiKey', id: auth.context.credentialId, apiKeyType: 'full' }
        : { type: 'system', id: null };
    const userAgent = request.headers['user-agent'];
    const base: RequestContext = {
      requestId: request.id,
      origin: 'http',
      actor,
      organizationId: null,
      projectId: null,
      ip: request.ip,
      userAgent: typeof userAgent === 'string' ? userAgent : undefined,
    };
    const server = buildMcpServer(auth.context, base);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });

    await server.connect(transport);
    // Headers set by earlier hooks (CORS) live on the reply object, which hijack bypasses.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.hijack();
    try {
      await context.run(base, () => transport.handleRequest(request.raw, reply.raw, request.body));
    } catch (err) {
      request.log.error({ err }, 'MCP request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
      }
    }
  });

  const methodNotAllowed = async (_request: unknown, reply: import('fastify').FastifyReply) =>
    reply.code(405).header('Allow', 'POST').send(METHOD_NOT_ALLOWED);
  fastify.get('/mcp', methodNotAllowed);
  fastify.delete('/mcp', methodNotAllowed);
};
