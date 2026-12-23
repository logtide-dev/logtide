import type { FastifyPluginAsync } from 'fastify';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import type { LogLevel, MetadataFilter } from '@logtide/shared';
import {
  createLiveTailBatchFilter,
  metadataFiltersToClauses,
  notificationManager,
  type LogNotificationEvent,
  type LogSubscriber,
} from '../streaming/index.js';
import { createBoundedStream, logsMessages } from '../streaming/bounded-stream.js';
import { isActiveUser, watchAccess } from '../streaming/access-watch.js';
import { takeStreamSlot, TOO_MANY_STREAMS } from '../streaming/stream-slots.js';
import { randomUUID } from 'crypto';
import { verifyProjectAccess } from '../auth/verify-project-access.js';
import { buildLogFilter, LogQueryError, type SearchMode } from './build-log-filter.js';
import { mapApiLog } from './service.js';
import { readLogFilterRequest } from './filter-params.js';

const asList = <T>(value: T | T[] | undefined): T[] | undefined =>
  value === undefined ? undefined : Array.isArray(value) ? value : [value];

/**
 * WebSocket routes for real-time log streaming.
 *
 * Uses PostgreSQL LISTEN/NOTIFY for real-time notifications.
 * When a notification is received, fetches full logs from database
 * and sends to the WebSocket client after applying filters.
 *
 * Rate limiting note: WebSocket connections are long-lived and authenticated.
 * Connection rate is implicitly limited by authentication requirements.
 */
const websocketRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/v1/logs/ws', {
    websocket: true,
    // Rate-limit the connection upgrade: the handler does a session lookup and a
    // project-membership check (DB), so cap the connection attempt rate per client.
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (socket, req: any) => {
    const { projectId, service, level, hostname, token, q, searchMode, metadata_filters } = req.query as {
      projectId: string;
      service?: string | string[];
      level?: LogLevel | LogLevel[];
      hostname?: string | string[];
      token?: string;
      q?: string | string[];
      searchMode?: string | string[];
      metadata_filters?: string | string[];
    };

    if (!projectId) {
      socket.close(1008, 'projectId required');
      return;
    }

    // The auth plugin runs onRequest for this upgrade and authenticates via the
    // single-use stream ticket (?ticket=) or a legacy session token (?token=),
    // attaching the user to the request. Prefer that. Fall back to validating a
    // session token directly only if no user was attached. Either way, verify the
    // authenticated user actually has access to the requested project: the REST
    // log/trace/metric routes all gate on verifyProjectAccess; without the same
    // check here, any authenticated user could live-tail any project's logs by
    // passing a foreign projectId (cross-tenant leak).
    let reader: string | undefined;
    try {
      let userId: string | undefined = (req as any).user?.id;

      if (!userId) {
        if (!token) {
          socket.close(1008, 'Authentication required');
          return;
        }

        const session = await db
          .selectFrom('sessions')
          .innerJoin('users', 'users.id', 'sessions.user_id')
          .select(['users.id as userId', 'sessions.expires_at'])
          .where('sessions.token', '=', token)
          .executeTakeFirst();

        if (!session || new Date(session.expires_at) < new Date()) {
          socket.close(1008, 'Invalid or expired authentication token');
          return;
        }

        userId = session.userId;
      }

      reader = userId;
      const hasAccess = await verifyProjectAccess(projectId, userId);
      if (!hasAccess) {
        socket.close(1008, 'Access denied for the requested project');
        return;
      }
    } catch (error) {
      console.error('[WebSocket] Authentication error:', error);
      socket.close(1011, 'Internal Server Error');
      return;
    }

    const userId: string = reader!;

    const release = await takeStreamSlot(userId);
    if (!release) {
      socket.close(1008, TOO_MANY_STREAMS);
      return;
    }
    // A client that left during the checks above emits no close event any more.
    if (socket.readyState !== 1) {
      release();
      return;
    }
    // Also for the ways out below, before the stream is set up.
    socket.once('close', release);

    // Generate unique subscriber ID
    const subscriberId = randomUUID();

    // Parse filter arrays
    const serviceFilter = asList(service);
    const levelFilter = asList(level);
    const hostnameFilter = asList(hostname);

    // Track socket state for safe sending
    let isSocketOpen = true;

    // What waits for a client that reads slowly, or not at all, is bounded.
    const stream = createBoundedStream(
      {
        write: (data, taken) => {
          if (socket.readyState === 1) socket.send(data, taken);
        },
        drop: () => socket.close(1013, 'Live tail fell behind'),
      },
      (skipped) =>
        JSON.stringify({
          type: 'warning',
          error: `This connection is too slow for the live tail: ${skipped} logs were not sent. Search to see them all.`,
          skipped,
        }),
    );

    // Helper function to safely send data to WebSocket. `lines` is the number
    // of logs in it, counted when the client is too far behind to take them.
    const safeSend = (data: string, lines = 0): boolean => {
      if (!isSocketOpen || socket.readyState !== 1) { // 1 = OPEN
        return false;
      }
      try {
        return stream.send(data, lines);
      } catch (error) {
        console.error(`[WebSocket:${subscriberId}] Send error:`, error);
        return false;
      }
    };

    // Compile q with the same parser and limits as the REST endpoints, so the
    // socket reports the same error text. A query that does not compile closes
    // the socket: it never falls back to streaming unfiltered logs.
    const rejectQuery = (error: string, position: number) => {
      safeSend(JSON.stringify({ type: 'error', error, position }));
      socket.close(1008, 'Invalid query');
    };
    if (q !== undefined && typeof q !== 'string') {
      rejectQuery('q must be a single string', 0);
      return;
    }
    if (searchMode !== undefined && searchMode !== 'fulltext' && searchMode !== 'substring') {
      rejectQuery('searchMode must be fulltext or substring', 0);
      return;
    }

    // Legacy metadata_filters: same JSON and validation as the REST endpoints,
    // evaluated in memory as query field clauses.
    let legacyMetadata: MetadataFilter[] | undefined;
    if (metadata_filters !== undefined) {
      if (typeof metadata_filters !== 'string') {
        rejectQuery('metadata_filters must be a single string', 0);
        return;
      }
      const read = readLogFilterRequest({ metadata_filters });
      if (!read.ok) {
        rejectQuery(read.body.error, 0);
        return;
      }
      legacyMetadata = read.value.metadata_filters;
    }

    let filterBatch: ReturnType<typeof createLiveTailBatchFilter>;
    try {
      const built = buildLogFilter({
        q,
        searchMode: searchMode as SearchMode | undefined,
        service: serviceFilter,
        level: levelFilter,
        hostname: hostnameFilter,
        metadata_filters: legacyMetadata,
      });
      filterBatch = createLiveTailBatchFilter(
        {
          services: serviceFilter,
          levels: levelFilter,
          hostnames: hostnameFilter,
          query: legacyMetadata
            ? { ...built.query, fields: [...built.query.fields, ...metadataFiltersToClauses(legacyMetadata)] }
            : built.query,
        },
        async () => {
          const project = await db
            .selectFrom('projects')
            .select('organization_id')
            .where('id', '=', projectId)
            .executeTakeFirstOrThrow();
          return project.organization_id;
        },
      );
    } catch (err) {
      if (err instanceof LogQueryError) {
        rejectQuery(err.message, err.position);
        return;
      }
      console.error(`[WebSocket:${subscriberId}] Query compile error:`, err);
      socket.close(1011, 'Internal Server Error');
      return;
    }

    // Rows that are left out are always said, once per reason: the page keeps the text on screen.
    const warned = new Set<string>();
    const warn = (error: string) => {
      if (warned.has(error)) return;
      if (safeSend(JSON.stringify({ type: 'warning', error }))) warned.add(error);
    };

    // Define subscriber for PostgreSQL LISTEN/NOTIFY
    const subscriber: LogSubscriber = {
      id: subscriberId,
      projectId,
      services: serviceFilter,
      levels: levelFilter,

      // Notification handler: fetch logs and send to WebSocket
      onNotification: async (event: LogNotificationEvent) => {
        // Skip if socket is no longer open
        if (!isSocketOpen) {
          return;
        }

        try {
          // Fetch full logs from database (by log IDs)
          // This query is fast because log IDs are primary keys (indexed)
          const logs = await reservoir.getByIds({
            ids: event.logIds,
            projectId,
          });

          if (logs.length === 0) {
            return;
          }

          // Server-side filters: legacy service / level / hostname lists AND q
          const { matched: filteredLogs, incomplete } = await filterBatch(logs);
          if (incomplete) {
            warn('Some rows may be missing: the regex took too long on new logs. Simplify it, or search to see them all.');
          }

          if (filteredLogs.length === 0) {
            return;
          }

          // Same payload as the REST endpoints (hostname, spanId, sessionId included)
          const apiLogs = filteredLogs.map(mapApiLog);

          // Send to WebSocket client (safe send checks socket state)
          // A large batch goes in several messages, oldest first: the page puts each on top.
          let messages = logsMessages(apiLogs);
          if (messages.length > 1) {
            apiLogs.sort((x, y) => new Date(x.time).getTime() - new Date(y.time).getTime());
            messages = logsMessages(apiLogs);
          }
          if (isSocketOpen && socket.readyState === 1) stream.sendBatch(messages);
        } catch (error) {
          console.error(`[WebSocket:${subscriberId}] Error handling notification:`, error);
          warn('Some rows may be missing: new logs could not be read for a moment. Search to see them all.');
        }
      },
    };

    // Register subscriber with notification manager
    const unsubscribe = notificationManager.subscribe(subscriber);

    // The reader can lose the project while the socket stays open.
    const unwatch = watchAccess({
      userId,
      stillAllowed: async () => (await isActiveUser(userId)) && (await verifyProjectAccess(projectId, userId)),
      revoke: () => {
        cleanup();
        socket.close(1008, 'Access to this project was removed');
      },
    });

    // Cleanup function to ensure proper resource release
    const cleanup = () => {
      if (!isSocketOpen) return; // Already cleaned up
      isSocketOpen = false;
      release();
      stream.close();
      unwatch();
      unsubscribe();
    };

    // Send initial connection message
    safeSend(JSON.stringify({ type: 'connected', subscriberId }));

    // Cleanup on disconnect
    socket.on('close', () => {
      console.log(`[WebSocket] Client disconnected: ${subscriberId}`);
      cleanup();
    });

    socket.on('error', (err: Error) => {
      console.error(`[WebSocket] Socket error (${subscriberId}):`, err);
      cleanup();
      // Close the socket on error to prevent memory leaks
      try {
        socket.close();
      } catch {
        // Socket may already be closed
      }
    });
  });
};

export default websocketRoutes;
