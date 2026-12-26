import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import fp from 'fastify-plugin';
import type { ApiKeyType } from '@logtide/shared';
import { apiKeysService } from '../api-keys/service.js';
import { usersService } from '../users/service.js';
import { settingsService } from '../settings/service.js';
import { bootstrapService } from '../bootstrap/service.js';
import { streamTicketService } from '../streaming/stream-ticket-service.js';
import { matchesServiceToken } from './middleware.js';
import { asIngestError } from '../ingestion/storage-write.js';
import { isAllowedByAllowlist, normalizeIp } from './origin-allowlist.js';

declare module 'fastify' {
  interface FastifyRequest {
    authenticated: boolean;
    projectId?: string;
    organizationId?: string;
    apiKeyId?: string;
    apiKeyType?: ApiKeyType;
  }
}

/**
 * Authentication plugin for API routes.
 * Rate limiting note: This plugin handles authentication only.
 * Rate limiting is configured globally via @fastify/rate-limit in server.ts
 * with separate limits for auth endpoints (10 req/15min) and ingestion (200 req/min).
 */
const authPlugin: FastifyPluginAsync = async (fastify) => {
  fastify.decorateRequest('authenticated', false);
  fastify.decorateRequest('projectId', undefined);
  fastify.decorateRequest('organizationId', undefined);
  fastify.decorateRequest('apiKeyId', undefined);
  fastify.decorateRequest('apiKeyType', undefined);

  // A rejection returns the reply: without it Fastify goes on to the next hook
  // while the answer is still being sent.
  fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    // Skip auth for public routes and session-based auth routes
    if (
      request.url === '/health' ||
      request.url.startsWith('/api/v1/auth') ||
      request.url.startsWith('/api/v1/organizations') ||
      request.url.startsWith('/api/v1/projects') ||
      request.url.startsWith('/api/v1/alerts') ||
      request.url.startsWith('/api/v1/notifications') ||
      request.url.startsWith('/api/v1/invitations') ||
      request.url.startsWith('/api/v1/status') ||
      request.url.startsWith('/api/v1/status-incidents') ||
      request.url.startsWith('/api/v1/maintenances') ||
      // Inbound webhook receivers (#155): the URL token is the credential,
      // verified by the route itself.
      request.url.startsWith('/api/v1/receivers') ||
      // Extension routes pick their own auth (api.auth.* preHandlers) or
      // verify the request themselves (e.g. payment-provider webhooks).
      request.url.startsWith('/api/v1/ext/') ||
      // MCP endpoint: the route authenticates itself (API keys and access tokens).
      request.url === '/mcp' ||
      request.url.startsWith('/mcp?')
    ) {
      return;
    }

    const apiKey = request.headers['x-api-key'] as string;
    const authHeader = request.headers['authorization'] as string;
    const tokenParam = (request.query as any)?.token as string | undefined;
    const ticketParam = (request.query as any)?.ticket as string | undefined;

    // 0. Try a single-use stream ticket first (for WebSocket/SSE - the browser
    // cannot send headers, and this avoids putting the session token in the URL).
    if (ticketParam) {
      const userId = await streamTicketService.consumeTicket(ticketParam);
      if (!userId) {
        return reply.code(401).send({
          error: 'Unauthorized',
          message: 'Invalid or expired stream ticket',
        });
      }

      const user = await usersService.getUserById(userId);
      if (!user) {
        return reply.code(401).send({
          error: 'Unauthorized',
          message: 'Invalid or expired stream ticket',
        });
      }

      request.authenticated = true;
      (request as any).user = user;
      return;
    }

    // 1. Try token from query param first (for SSE - EventSource can't send headers)
    if (tokenParam) {
      const user = await usersService.validateSession(tokenParam);

      if (!user) {
        return reply.code(401).send({
          error: 'Unauthorized',
          message: 'Invalid or expired session token',
        });
      }

      request.authenticated = true;
      (request as any).user = user; // Set user for session-based routes
      // Note: projectId will be extracted from query params in the route handler
      return;
    }

    // 2. Try API key (priority for ingestion/machine-to-machine)
    if (apiKey) {
      // A key that cannot be looked up is not a wrong key, and a 500 makes
      // OpenTelemetry exporters drop what they were sending.
      const result = await apiKeysService.verifyApiKey(apiKey).catch((err: unknown) => {
        throw asIngestError(err);
      });

      if (!result) {
        // Attribute attempts with a revoked key to its project (health check).
        // The response stays identical: never disclose that the key was revoked.
        await apiKeysService.recordRevokedKeyAttempt(apiKey);
        return reply.code(401).send({
          error: 'Unauthorized',
          message: 'Invalid API key',
        });
      }

      // Origin/IP allowlist check
      const origin = request.headers['origin'] as string | undefined;
      if (!isAllowedByAllowlist(result.allowedOrigins, origin, request.ip)) {
        // Name the address we matched: behind a reverse proxy it is the
        // proxy's own address until TRUST_PROXY is set, and the caller (who
        // holds a valid key) has no other way to see that.
        return reply.code(403).send({
          error: 'Forbidden',
          message: `Request origin or IP not in API key allowlist (request IP: ${request.ip ? normalizeIp(request.ip) : 'unknown'})`,
        });
      }

      // Decorate request with project and organization context
      request.authenticated = true;
      request.projectId = result.projectId;
      request.organizationId = result.organizationId;
      request.apiKeyId = result.id;
      request.apiKeyType = result.type;
      return;
    }

    // 3. Try Bearer token (session-based auth) for UI
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.substring(7); // Remove 'Bearer ' prefix

      // Admin service token (hosting seam): leave it to the route-level
      // `authenticate`, which honors it only on routes that opted in via
      // `config.allowServiceToken`. Everywhere else it falls through to the
      // session check below and is rejected as an invalid session.
      if (request.routeOptions?.config?.allowServiceToken && matchesServiceToken(token)) {
        return;
      }

      const user = await usersService.validateSession(token);

      if (!user) {
        return reply.code(401).send({
          error: 'Unauthorized',
          message: 'Invalid or expired session token',
        });
      }

      // Session is valid - set user and projectId comes from query params
      request.authenticated = true;
      (request as any).user = user; // Set user for session-based routes
      // Note: projectId will be extracted from query params in the route handler
      return;
    }

    // 4. Fallback to auth-free mode if enabled
    const authMode = await settingsService.getAuthMode();
    if (authMode === 'none') {
      const defaultUser = await bootstrapService.getDefaultUser();
      if (defaultUser) {
        request.authenticated = true;
        // In auth-free mode, projectId comes from query params
        return;
      }
    }

    // No auth provided
    return reply.code(401).send({
      error: 'Unauthorized',
      message: 'Missing X-API-Key header or Authorization token',
    });
  });
};

export default fp(authPlugin, {
  name: 'auth',
  fastify: '5.x',
});
