import { z } from 'zod';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { sessionsService } from '../../sessions/service.js';
import { webVitalsService } from '../../web-vitals/service.js';
import { auditLogService } from '../../audit-log/service.js';
import { McpToolError, pickProject, requireCapability, requireScope, type McpAccessContext } from '../access-context.js';
import { inProject, isoDate, MAX_RANGE_MS, runTool } from '../output.js';
import { projectIdArg } from './logs.js';
import { viewSession, viewSessionEvent, viewWebVitals } from '../views/sessions.js';

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;

const fromArg = isoDate
  .optional()
  .describe('Start of the time range, ISO 8601. Defaults to 24 hours before "to". The range cannot exceed 31 days.');
const toArg = isoDate.optional().describe('End of the time range, ISO 8601. Defaults to now.');

function resolveRange(from: string | undefined, to: string | undefined): { from: Date; to: Date } {
  const toDate = to ? new Date(to) : new Date();
  const fromDate = from ? new Date(from) : new Date(toDate.getTime() - DEFAULT_WINDOW_MS);
  if (fromDate.getTime() > toDate.getTime()) throw new McpToolError('from must be before to');
  if (toDate.getTime() - fromDate.getTime() > MAX_RANGE_MS) throw new McpToolError('Time range cannot exceed 31 days');
  return { from: fromDate, to: toDate };
}

/** Same audit actions as the REST routes. Credentials here are always access tokens. */
function audit(
  ctx: McpAccessContext,
  project: { organizationId: string },
  action: 'data.sessions_listed' | 'data.session_events_viewed',
  target: { type: string; id: string },
  metadata: Record<string, unknown>,
): void {
  const actor =
    ctx.owner.type === 'user'
      ? { type: 'user' as const, id: ctx.owner.userId }
      : { type: 'system' as const, id: null };
  void auditLogService.record(
    {
      action,
      target,
      metadata: { ...metadata, via: 'mcp', accessTokenId: ctx.credentialId },
      organizationId: project.organizationId,
      actor,
    },
    { buffered: true },
  );
}

export function registerSessionTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('sessions')) return;

  server.registerTool(
    'list_sessions',
    {
      description:
        'List user sessions of one project (browser sessions with event and error counts, entry URL and user). ' +
        'Without from/to the last 24 hours are used. Page with cursor.',
      inputSchema: {
        projectId: projectIdArg,
        from: fromArg,
        to: toArg,
        hasErrors: z.boolean().optional().describe('true: only sessions with errors; false: only sessions without.'),
        service: z.string().max(200).optional().describe('Only sessions of this service.'),
        limit: z.number().int().min(1).max(50).default(20).describe('Maximum sessions returned, 1 to 50. Default 20.'),
        cursor: z.string().max(512).optional().describe('The nextCursor of a previous list_sessions response.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_sessions', async () => {
        requireScope(ctx, 'sessions');
        const project = pickProject(ctx, args.projectId);
        await requireCapability(project.organizationId, 'sessions.enabled');
        const range = resolveRange(args.from, args.to);
        let result;
        try {
          result = await inProject(base, project, () =>
            sessionsService.listSessions({
              projectId: project.id,
              from: range.from,
              to: range.to,
              hasErrors: args.hasErrors,
              service: args.service,
              limit: args.limit,
              cursor: args.cursor,
            }),
          );
        } catch (err) {
          if (err instanceof RangeError) throw new McpToolError(err.message);
          throw err;
        }
        audit(ctx, project, 'data.sessions_listed', { type: 'project', id: project.id }, {
          from: args.from,
          to: args.to,
          hasErrors: args.hasErrors,
          service: args.service,
        });
        return { sessions: result.sessions.map(viewSession), nextCursor: result.nextCursor ?? null };
      }),
  );

  server.registerTool(
    'get_session_events',
    {
      description:
        'The events of one session in chronological order, with the error group of error events. ' +
        'Messages and metadata are shortened like in search_logs. truncated is true when the session has more events than limit.',
      inputSchema: {
        projectId: projectIdArg,
        sessionId: z.string().min(1).max(256).describe('Session id from list_sessions.'),
        limit: z.number().int().min(1).max(300).default(100).describe('Maximum events returned, 1 to 300. Default 100.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_session_events', async () => {
        requireScope(ctx, 'sessions');
        const project = pickProject(ctx, args.projectId);
        await requireCapability(project.organizationId, 'sessions.enabled');
        const result = await inProject(base, project, () =>
          sessionsService.getSessionEvents({ projectId: project.id, sessionId: args.sessionId, limit: args.limit }),
        );
        if (result.events.length === 0) throw new McpToolError('Session not found');
        audit(ctx, project, 'data.session_events_viewed', { type: 'session', id: args.sessionId }, {
          projectId: project.id,
          limit: args.limit,
        });
        return {
          events: result.events.map(viewSessionEvent),
          window: result.window,
          truncated: result.truncated,
        };
      }),
  );

  server.registerTool(
    'web_vitals_summary',
    {
      description:
        'Web vitals of one project: p75, rating and distribution per metric, and the busiest routes. ' +
        'Without from/to the last 24 hours are used.',
      inputSchema: { projectId: projectIdArg, from: fromArg, to: toArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('web_vitals_summary', async () => {
        requireScope(ctx, 'sessions');
        const project = pickProject(ctx, args.projectId);
        await requireCapability(project.organizationId, 'web_vitals.enabled');
        const range = resolveRange(args.from, args.to);
        const result = await inProject(base, project, () =>
          webVitalsService.getSummary({ projectId: project.id, from: range.from, to: range.to }),
        );
        return viewWebVitals(result);
      }),
  );
}
