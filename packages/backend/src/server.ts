import { noteIgnoredForwardedFor } from './utils/ignored-proxy.js';
import Fastify, { type FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { config, isRedisConfigured } from './config/index.js';
import { getConnection } from './queue/connection.js';
import { notificationManager } from './modules/streaming/index.js';
import authPlugin from './modules/auth/plugin.js';
import { contextPlugin } from './context/index.js';
import { ingestionRoutes } from './modules/ingestion/index.js';
import { queryRoutes } from './modules/query/index.js';
import { alertsRoutes } from './modules/alerts/index.js';
import { detectionPacksRoutes } from './modules/detection-packs/index.js';
import { usersRoutes } from './modules/users/routes.js';
import { projectsRoutes } from './modules/projects/routes.js';
import { organizationsRoutes } from './modules/organizations/routes.js';
import { StorageUnavailableError } from './modules/ingestion/storage-write.js';
import { upgradeHintFor } from './modules/organizations/upgrade-handoff.js';
import { invitationsRoutes } from './modules/invitations/routes.js';
import { notificationsRoutes } from './modules/notifications/routes.js';
import { apiKeysRoutes } from './modules/api-keys/routes.js';
import { accessTokensRoutes } from './modules/access-tokens/routes.js';
import { aiPricesRoutes } from './modules/ai-prices/routes.js';
import { mcpRoutes } from './modules/mcp/routes.js';
import { receiversRoutes } from './modules/receivers/routes.js';
import { receiversIngestRoutes } from './modules/receivers/ingest-routes.js';
import dashboardRoutes from './modules/dashboard/routes.js';
import { sigmaRoutes } from './modules/sigma/routes.js';
import { siemRoutes } from './modules/siem/routes.js';
import { complianceRoutes } from './modules/compliance/routes.js';
import { registerSiemSseRoutes } from './modules/siem/sse-events.js';
import { incidentsRoutes } from './modules/incidents/routes.js';
import { adminRoutes } from './modules/admin/index.js';
import { publicAuthRoutes, authenticatedAuthRoutes, adminAuthRoutes } from './modules/auth/external-routes.js';
import { otlpRoutes, otlpTraceRoutes, otlpMetricRoutes } from './modules/otlp/index.js';
import { tracesRoutes, spanRoutes } from './modules/traces/index.js';
import { metricsRoutes } from './modules/metrics/index.js';
import { onboardingRoutes } from './modules/onboarding/index.js';
import { exceptionsRoutes } from './modules/exceptions/index.js';
import { settingsRoutes, publicSettingsRoutes, settingsService } from './modules/settings/index.js';
import { retentionRoutes } from './modules/retention/index.js';
import { correlationRoutes, patternRoutes } from './modules/correlation/index.js';
import { piiMaskingRoutes } from './modules/pii-masking/index.js';
import { pipelineRoutes } from './modules/log-pipeline/index.js';
import { customDashboardsRoutes } from './modules/custom-dashboards/index.js';
import { savedSearchesRoutes } from './modules/saved-searches/index.js';
import { usageRoutes, meteringRecorder, meteringService } from './modules/metering/index.js';
import { capabilitiesRoutes, adminEntitlementsRoutes } from './modules/capabilities/index.js';
import { QuotaEvaluator } from './capabilities/index.js';
import { loadExternalHooks } from './hooks/index.js';
import { loadExtensionModules, initExtensions, type ExtensionRuntime } from './extensions/index.js';
import { allowOwnJsonParser } from './extensions/json-parser.js';
import { storageSnapshotJob } from './modules/metering/storage-snapshot.js';
import { monitoringRoutes, heartbeatRoutes, publicStatusRoutes, statusPageRoutes } from './modules/monitoring/index.js';
import { hardwareRoutes } from './modules/hardware/index.js';
import { statusIncidentRoutes } from './modules/status-incidents/routes.js';
import { maintenanceRoutes } from './modules/maintenances/routes.js';
import { sessionsRoutes } from './modules/sessions/routes.js';
import { webVitalsRoutes } from './modules/web-vitals/routes.js';
import { sourcemapsRoutes } from './modules/sourcemaps/index.js';
import { auditLogRoutes, auditLogService } from './modules/audit-log/index.js';
import { bootstrapService } from './modules/bootstrap/index.js';
import { recordShippedPrices } from './modules/ai-prices/history.js';
import { providerService } from './modules/auth/provider-service.js';
import { assertTermsCompatibleWithAuthMode } from './modules/users/terms.js';
import { runDataAvailabilityBackfill } from './modules/projects/data-availability-backfill.js';
import { integrationsRoutes } from './modules/integrations/routes.js';
import { notificationChannelsRoutes } from './modules/notification-channels/index.js';
import { notificationRoutingRoutes } from './modules/notification-channels/routing-preview.routes.js';
import { digestsRoutes } from './modules/digests/routes.js';
import { digestsPublicRoutes } from './modules/digests/public-routes.js';
import { webhookDeliveriesRoutes } from './modules/webhooks/routes.js';
import internalLoggingPlugin from './plugins/internal-logging-plugin.js';
import compressionPlugin from './plugins/compression.js';
import { redactSearchText, requestLogger } from './utils/redact-url.js';
import { initializeInternalLogging, shutdownInternalLogging } from './utils/internal-logger.js';
import websocketPlugin from './plugins/websocket.js';
import websocketRoutes from './modules/query/websocket.js';
import streamTicketRoutes from './modules/streaming/stream-ticket-routes.js';
import { enrichmentService } from './modules/siem/enrichment-service.js';
import { validateStorageConfig } from './database/storage-config.js';
import { shutdownReservoir } from './database/reservoir.js';
import { startIngestionBeat } from './modules/siem/detectors/volume/alive.js';
import { startMetricSources, stopMetricSources } from './modules/metrics/sources/registry.js';
import { backfillMetricSources } from './modules/metrics/sources/backfill.js';

/** Holes the backends fill in themselves: a restart, not a downgrade of days. */
const SHORT_HOLE_MS = 2 * 60 * 60 * 1000;
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { fastifyTrustProxy } from './config/trust-proxy.js';
import { shutdownInOrder } from './utils/shutdown.js';
import { rateLimitKeyGenerator } from './utils/rate-limit-key.js';
import { createRouteRateLimitStore } from './utils/rate-limit-store.js';
import { startOtlpGrpc, type RouteStore } from './modules/otlp/grpc/start.js';
import { DEFAULT_BODY_BYTES } from './utils/input-limits.js';
import { boundBodies, jsonText, ServerBusyError } from './modules/otlp/bound.js';

const __serverDirname = path.dirname(fileURLToPath(import.meta.url));
const packageJson = JSON.parse(readFileSync(path.resolve(__serverDirname, '../package.json'), 'utf-8'));

const PORT = config.PORT;
const HOST = config.HOST;

const quotaEvaluator = new QuotaEvaluator(meteringService);

export { rateLimitKeyGenerator };

declare module 'fastify' {
  interface FastifyInstance {
    rateLimitStoreOf: RouteStore;
  }
}

export type BuildOptions = FastifyServerOptions & {
  /** Registered extensions (from initExtensions); their routes are mounted last. */
  extensions?: ExtensionRuntime;
};

export async function build(opts: BuildOptions = {}) {
  const { extensions, ...fastifyOpts } = opts;

  // Terms seam + auth-free mode can never work together (the default user
  // could never accept): refuse to build the app. No query when inactive.
  await assertTermsCompatibleWithAuthMode();

  const fastify = Fastify({
    logger: requestLogger,
    bodyLimit: DEFAULT_BODY_BYTES,
    trustProxy: fastifyTrustProxy(config.TRUST_PROXY),
    ...fastifyOpts,
  });
  if (config.TRUST_PROXY === false) {
    fastify.addHook('onRequest', async (request) => noteIgnoredForwardedFor(request.ip, request.headers['x-forwarded-for']));
  }
  // Before every route: no body is read or parsed without room for it.
  boundBodies(fastify);
  // Fastify's own JSON parser, behind the same measure.
  const parseJson = fastify.getDefaultJsonParser('error', 'error');
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    jsonText(request, body as Buffer).then(
      (text) => parseJson(request, text, done),
      (error) => done(error, undefined)
    );
  });
  // First, so that no plugin after it logs what was searched for.
  redactSearchText(fastify);

  // Global error handler: ensure client errors return proper 4xx, not 500
  fastify.setErrorHandler((error, request, reply) => {
    const errMessage = error instanceof Error ? error.message : 'Unknown error';

    // Determine HTTP status code:
    // 1. error.statusCode set by Fastify (validation, rate limit) or custom parsers
    // 2. Fastify validation errors have a .validation property → 400
    // 3. ZodError (name === 'ZodError') → 400
    // 4. Default → 500
    let statusCode = typeof (error as any).statusCode === 'number'
      ? (error as any).statusCode
      : undefined;

    if (!statusCode && ((error as any).validation || (error as any).code === 'FST_ERR_VALIDATION')) {
      statusCode = 400;
    }

    if (!statusCode && (error as any).name === 'ZodError') {
      statusCode = 400;
    }

    if (statusCode && statusCode >= 400 && statusCode < 500) {
      const body: Record<string, unknown> = { statusCode, error: errMessage };
      if ((error as any).validation) {
        body.details = (error as any).validation;
      } else if ((error as any).name === 'ZodError' && Array.isArray((error as any).issues)) {
        body.details = (error as any).issues;
      }
      if (typeof (error as any).code === 'string') {
        body.code = (error as any).code;
      }
      Object.assign(body, upgradeHintFor(error));
      reply.code(statusCode).send(body);
      return;
    }

    // Expected on a full server, and not worth a line for each request.
    if (error instanceof ServerBusyError) {
      reply
        .code(error.statusCode)
        .header('Retry-After', String(error.retryAfterSeconds))
        .send({ statusCode: error.statusCode, error: error.message, code: error.code });
      return;
    }

    // Server errors (5xx) or unknown - never expose internal details to clients
    request.log.error(error);
    if (error instanceof StorageUnavailableError) {
      reply
        .code(error.statusCode)
        .header('Retry-After', String(error.retryAfterSeconds))
        .send({ statusCode: error.statusCode, error: error.message, code: error.code });
      return;
    }
    reply.code(statusCode || 500).send({
      statusCode: statusCode || 500,
      error: 'Internal Server Error',
    });
  });

  await fastify.register(cors, {
    origin: true,
    credentials: true,
  });

  await fastify.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        imgSrc: ["'self'", "data:", "https:"],
      }
    },
    crossOriginEmbedderPolicy: false,
  });

  const redisConn = getConnection();
  const useRedis = isRedisConfigured() && redisConn;
  // Keeps the counter of each route within reach of OTLP over gRPC.
  const rateLimitStore = createRouteRateLimitStore(useRedis ? redisConn : undefined);
  await fastify.register(rateLimit, {
    max: config.RATE_LIMIT_MAX,
    timeWindow: config.RATE_LIMIT_WINDOW,
    keyGenerator: rateLimitKeyGenerator,
    store: rateLimitStore.Store,
  });
  fastify.decorate('rateLimitStoreOf', rateLimitStore.route);
  console.log(
    useRedis
      ? '[RateLimit] Using Redis store (distributed rate limiting)'
      : '[RateLimit] Using in-memory store (single instance only)'
  );

  await fastify.register(internalLoggingPlugin);
  await fastify.register(compressionPlugin);

  fastify.get('/health', async () => {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      version: packageJson.version,
    };
  });

  await fastify.register(usersRoutes, { prefix: '/api/v1/auth' });
  await fastify.register(publicAuthRoutes, { prefix: '/api/v1/auth' });
  await fastify.register(publicSettingsRoutes, { prefix: '/api/v1/auth', extensions });
  await fastify.register(authenticatedAuthRoutes, { prefix: '/api/v1/auth' });
  await fastify.register(adminAuthRoutes, { prefix: '/api/v1/admin/auth' });
  await fastify.register(organizationsRoutes, { prefix: '/api/v1/organizations' });
  await fastify.register(aiPricesRoutes, { prefix: '/api/v1/ai-prices' });
  await fastify.register(invitationsRoutes, { prefix: '/api/v1/invitations' });
  await fastify.register(projectsRoutes, { prefix: '/api/v1/projects' });
  await fastify.register(notificationsRoutes, { prefix: '/api/v1/notifications' });
  await fastify.register(notificationChannelsRoutes, { prefix: '/api/v1/notification-channels' });
  await fastify.register(integrationsRoutes, { prefix: '/api/v1/integrations' });
  await fastify.register(notificationRoutingRoutes, { prefix: '/api/v1/notification-routing' });
  await fastify.register(digestsRoutes, { prefix: '/api/v1/digests' });
  // Public one-click unsubscribe: the URL token is the credential, no auth (#154)
  await fastify.register(digestsPublicRoutes, { prefix: '/api/v1/digests' });
  await fastify.register(webhookDeliveriesRoutes, { prefix: '/api/v1/webhooks' });
  await fastify.register(onboardingRoutes, { prefix: '/api/v1/onboarding' });
  await fastify.register(alertsRoutes, { prefix: '/api/v1/alerts' });
  await fastify.register(detectionPacksRoutes, { prefix: '/api/v1/detection-packs' });
  await fastify.register(sigmaRoutes);
  await fastify.register(siemRoutes);
  await fastify.register(complianceRoutes);
  await fastify.register(registerSiemSseRoutes);
  await fastify.register(incidentsRoutes);
  await fastify.register(exceptionsRoutes);
  await fastify.register(apiKeysRoutes, { prefix: '/api/v1/projects' });
  await fastify.register(receiversRoutes, { prefix: '/api/v1/projects' });
  await fastify.register(receiversIngestRoutes, { prefix: '/api/v1/receivers' });
  await fastify.register(dashboardRoutes);
  await fastify.register(adminRoutes, { prefix: '/api/v1/admin' });
  await fastify.register(settingsRoutes, { prefix: '/api/v1/admin/settings' });
  await fastify.register(auditLogRoutes, { prefix: '/api/v1/audit-log' });
  await fastify.register(retentionRoutes, { prefix: '/api/v1/admin' });
  await fastify.register(adminEntitlementsRoutes, { prefix: '/api/v1/admin' });

  await fastify.register(authPlugin);

  // An unknown route is answered before its body is read. Otherwise the default
  // JSON parser runs first and a compressed body sent to a wrong path comes back
  // as a 400 "not valid JSON" instead of a 404.
  fastify.addHook('onRequest', async (request, reply) => {
    if (request.is404) {
      return reply.code(404).send({
        message: `Route ${request.method}:${request.url.split('?')[0]} not found`,
        error: 'Not Found',
        statusCode: 404,
      });
    }
  });
  await fastify.register(accessTokensRoutes, { prefix: '/api/v1/access-tokens' });
  await fastify.register(mcpRoutes);
  await fastify.register(contextPlugin);
  await fastify.register(streamTicketRoutes);
  await fastify.register(ingestionRoutes);
  await fastify.register(queryRoutes);
  await fastify.register(correlationRoutes, { prefix: '/api' });
  await fastify.register(patternRoutes, { prefix: '/api' });
  await fastify.register(piiMaskingRoutes, { prefix: '/api' });
  await fastify.register(pipelineRoutes, { prefix: '/api/v1/log-pipelines' });
  await fastify.register(customDashboardsRoutes, { prefix: '/api/v1/custom-dashboards' });
  await fastify.register(usageRoutes, { prefix: '/api/v1/usage' });
  await fastify.register(capabilitiesRoutes, { prefix: '/api/v1/capabilities' });
  await fastify.register(otlpRoutes);
  await fastify.register(otlpTraceRoutes);
  await fastify.register(otlpMetricRoutes);
  // Same routes under /api: a reverse proxy that forwards only /api to the
  // backend cannot reach /v1/otlp.
  await fastify.register(otlpRoutes, { prefix: '/api' });
  await fastify.register(otlpTraceRoutes, { prefix: '/api' });
  await fastify.register(otlpMetricRoutes, { prefix: '/api' });
  await fastify.register(tracesRoutes);
  await fastify.register(spanRoutes);
  await fastify.register(metricsRoutes, { prefix: '/api/v1/metrics' });
  await fastify.register(sessionsRoutes, { prefix: '/api/v1/sessions' });
  await fastify.register(webVitalsRoutes, { prefix: '/api/v1/web-vitals' });
  await fastify.register(sourcemapsRoutes);
  await fastify.register(websocketPlugin);
  await fastify.register(websocketRoutes);
  await fastify.register(monitoringRoutes, { prefix: '/api/v1/monitors' });
  await fastify.register(heartbeatRoutes, { prefix: '/api/v1/monitors' });
  await fastify.register(hardwareRoutes, { prefix: '/api/v1/hardware' });
  await fastify.register(publicStatusRoutes, { prefix: '/api/v1/status' });
  await fastify.register(statusPageRoutes, { prefix: '/api/v1/status-page' });
  await fastify.register(statusIncidentRoutes, { prefix: '/api/v1/status-incidents' });
  await fastify.register(maintenanceRoutes, { prefix: '/api/v1/maintenances' });
  await fastify.register(savedSearchesRoutes, { prefix: '/api/v1/saved-searches' });

  // Extension routes. The global auth plugin skips /api/v1/ext/, so each
  // route picks its own auth. The extra scope keeps whatever the plugin adds
  // (content-type parsers, hooks, decorators) away from core routes, even if
  // the extension wrapped its plugin with fastify-plugin.
  for (const { name, plugin } of extensions?.routes ?? []) {
    await fastify.register(
      async (scope) => {
        allowOwnJsonParser(scope);
        await scope.register(plugin);
      },
      { prefix: `/api/v1/ext/${name}` }
    );
  }

  return fastify;
}

async function start() {
  validateStorageConfig();

  await loadExternalHooks();
  const extensions = await initExtensions(await loadExtensionModules(), 'server');
  await bootstrapService.runInitialBootstrap();
  // The prices of this release join the history; a failure only leaves them to the next start.
  await recordShippedPrices().catch((error) => console.warn('[Server] AI prices not recorded:', (error as Error).message));
  if (config.AUTH_FORCE_LOCAL_LOGIN && (await providerService.forceEnableLocalProvider())) {
    console.warn('[Auth] AUTH_FORCE_LOCAL_LOGIN is set: email and password sign-in was disabled and is now enabled again. Unset the variable once access is restored.');
  }
  await initializeInternalLogging();
  auditLogService.start();
  await enrichmentService.initialize();
  await notificationManager.initialize(config.DATABASE_URL);
  meteringRecorder.start();
  quotaEvaluator.start();
  storageSnapshotJob.start();

  // Fail before the auth-free default setup runs (build() checks again).
  await assertTermsCompatibleWithAuthMode();

  const authMode = await settingsService.getAuthMode();
  if (authMode === 'none') {
    console.log('[Auth] Auth-free mode detected, ensuring default setup...');
    await bootstrapService.ensureDefaultSetup();
  }

  const app = await build({ extensions });

  let stopOtlpGrpc = async () => {};

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('[Server] Shutting down gracefully...');
    stopIngestionBeat();
    quotaEvaluator.stop();
    storageSnapshotJob.stop();
    await shutdownInOrder([
      // Sends what it holds to this server, so while it still listens.
      [{ name: 'internal logging', run: () => shutdownInternalLogging(), timeoutMs: 3000 }],
      // No more requests. The ones in progress still record usage and write to
      // the storage, so nothing is closed under them.
      [
        { name: 'OTLP gRPC', run: () => stopOtlpGrpc(), timeoutMs: 7000 },
        {
          name: 'HTTP',
          run: () => app.close(),
          timeoutMs: 5000,
          // Live streams and silent connections never end by themselves.
          onTimeout: () => app.server.closeAllConnections(),
        },
      ],
      // What they left in memory.
      [
        { name: 'metering', run: () => meteringRecorder.stop(), timeoutMs: 5000 },
        { name: 'audit log', run: () => auditLogService.shutdown(), timeoutMs: 5000 },
      ],
      [{ name: 'notifications', run: () => notificationManager.shutdown(), timeoutMs: 3000 }],
      [{ name: 'storage', run: () => shutdownReservoir(), timeoutMs: 8000 }],
      // After the last request: what they stored is written too.
      [{ name: 'metric sources', run: () => stopMetricSources(), timeoutMs: 3000 }],
    ]);
    process.exit(0);
  };

  const stopIngestionBeat = startIngestionBeat();

  process.on('SIGINT', () => shutdown());
  process.on('SIGTERM', () => shutdown());

  // Marks what a backend that stopped may not have written, before taking metrics.
  await startMetricSources();
  // Short holes (a restart) are filled in by the backends too, so a setup
  // without a worker does not keep the pages on the slower reads.
  const fillShortHoles = setInterval(() => {
    backfillMetricSources(Date.now(), { holesUpToMs: SHORT_HOLE_MS }).catch((error) => {
      console.error('[Metrics] filling a metric sources hole failed, trying again in a minute:', error);
    });
  }, 60_000);
  fillShortHoles.unref();

  try {
    await app.listen({ port: PORT, host: HOST });

    // Print startup banner
    try {
      const bannerPath = path.resolve(__serverDirname, '../ascii.txt');
      const banner = readFileSync(bannerPath, 'utf-8');
      console.log(banner);
    } catch { /* ascii art file missing, skip */ }
    console.log(`  LogTide v${packageJson.version} running on ${HOST}:${PORT}\n`);

    stopOtlpGrpc = await startOtlpGrpc(app.rateLimitStoreOf);

    // Fire-and-forget: one-shot backfill of project data-availability flags.
    // Guarded by system_settings so subsequent boots return immediately.
    runDataAvailabilityBackfill().catch((err) => {
      console.error('[data-availability] Backfill crashed:', err);
    });
  } catch (err) {
    (app.log as any).error(err as Error);
    await shutdownInternalLogging();
    process.exit(1);
  }
}

// Start the server directly when this file is run
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  start();
}
