import { z } from 'zod';
import { ERROR_GROUP_SORTS, ERROR_GROUP_STATUSES, type ErrorGroup } from '@logtide/shared';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { db } from '../../../database/connection.js';
import { ExceptionService } from '../../exceptions/service.js';
import { ErrorGroupTriageService } from '../../exceptions/triage-service.js';
import { McpToolError, assertItemReachable, pickProject, requireScope, type McpAccessContext } from '../access-context.js';
import { inOrganization, inProject, runTool, truncateLog } from '../output.js';
import { MAX_DETAIL_MESSAGE_CHARS, viewErrorEvent, viewErrorGroup, viewTrend } from '../views/errors.js';
import { projectIdArg } from './logs.js';

const exceptionService = new ExceptionService(db);
const triageService = new ErrorGroupTriageService(db);

const isoDate = z.iso.datetime({ offset: true });
const groupIdArg = z.string().uuid({ message: 'groupId must be a UUID' }).describe('Error group id from list_error_groups.');
const offsetArg = z.number().int().min(0).max(1000).default(0).describe('Items to skip, for paging, 0 to 1000. Default 0.');

/**
 * Loads an error group and checks this credential reaches it. A missing group
 * and a group out of reach answer with the same message.
 */
export async function loadReachableErrorGroup(ctx: McpAccessContext, groupId: string): Promise<ErrorGroup> {
  const group = await exceptionService.getErrorGroupById(groupId);
  if (!group) throw new McpToolError('Error group not found or not accessible');
  assertItemReachable(ctx, { organizationId: group.organizationId, projectId: group.projectId }, 'Error group');
  return group;
}

function inGroup<T>(base: RequestContext, group: ErrorGroup, fn: () => Promise<T>): Promise<T> {
  return group.projectId
    ? inProject(base, { id: group.projectId, organizationId: group.organizationId }, fn)
    : inOrganization(base, group.organizationId, fn);
}

export function registerErrorTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('errors')) return;

  server.registerTool(
    'list_error_groups',
    {
      description:
        'List the error groups (grouped exceptions) of one project, with counts, status and assignee name. ' +
        'Groups without a project are not listed. Page with offset.',
      inputSchema: {
        projectId: projectIdArg,
        status: z.enum(ERROR_GROUP_STATUSES).optional().describe('Only groups with this status.'),
        search: z.string().max(200).optional().describe('Text to find in the exception type or message.'),
        service: z.string().max(200).optional().describe('Only errors that affected this service.'),
        from: isoDate.optional().describe('Only groups seen at or after this time, ISO 8601.'),
        to: isoDate.optional().describe('Only groups seen at or before this time, ISO 8601.'),
        sort: z.enum(ERROR_GROUP_SORTS).optional().describe('last_seen (default), first_seen or events; always descending.'),
        limit: z.number().int().min(1).max(50).default(20).describe('Maximum groups returned, 1 to 50. Default 20.'),
        offset: offsetArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_error_groups', async () => {
        requireScope(ctx, 'errors');
        const project = pickProject(ctx, args.projectId);
        const result = await inProject(base, project, () =>
          exceptionService.getErrorGroups({
            organizationId: project.organizationId,
            projectIds: [project.id],
            status: args.status,
            search: args.search,
            service: args.service,
            from: args.from ? new Date(args.from) : undefined,
            to: args.to ? new Date(args.to) : undefined,
            sort: args.sort,
            limit: args.limit,
            offset: args.offset,
          }),
        );
        return {
          groups: result.groups.map((g) => viewErrorGroup(g)),
          total: result.total,
          hasMore: args.offset + result.groups.length < result.total,
        };
      }),
  );

  server.registerTool(
    'get_error_group',
    {
      description:
        'One error group with its 7-day daily trend and its latest events (stack frames with code context, and the log of each event). ' +
        'Long stack traces and logs are shortened.',
      inputSchema: {
        groupId: groupIdArg,
        events: z.number().int().min(0).max(5).default(3).describe('How many latest events to include, 0 to 5. Default 3.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_error_group', async () => {
        requireScope(ctx, 'errors');
        const group = await loadReachableErrorGroup(ctx, args.groupId);
        const { trend, events } = await inGroup(base, group, async () => ({
          trend: await exceptionService.getErrorGroupTrend(group.id, '1d', 7),
          events:
            args.events > 0
              ? await triageService.getEvents({
                  groupId: group.id,
                  organizationId: group.organizationId,
                  direction: 'older',
                  limit: args.events,
                })
              : null,
        }));
        return {
          group: viewErrorGroup(group, MAX_DETAIL_MESSAGE_CHARS),
          trend: viewTrend(trend),
          events: (events?.events ?? []).map(viewErrorEvent),
          hasMoreEvents: events?.hasOlder ?? false,
        };
      }),
  );

  server.registerTool(
    'get_error_group_logs',
    {
      description: 'The logs behind an error group, newest first. Long messages and oversized metadata are shortened.',
      inputSchema: {
        groupId: groupIdArg,
        limit: z.number().int().min(1).max(50).default(20).describe('Maximum logs returned, 1 to 50. Default 20.'),
        offset: offsetArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_error_group_logs', async () => {
        requireScope(ctx, 'errors');
        const group = await loadReachableErrorGroup(ctx, args.groupId);
        const result = await inGroup(base, group, () =>
          exceptionService.getLogsForErrorGroup({
            groupId: group.id,
            fingerprint: group.fingerprint,
            organizationId: group.organizationId,
            projectId: group.projectId,
            firstSeen: new Date(group.firstSeen),
            lastSeen: new Date(group.lastSeen),
            occurrenceCount: group.occurrenceCount,
            limit: args.limit,
            offset: args.offset,
          }),
        );
        return {
          logs: result.logs.map((l) =>
            truncateLog({
              id: l.id,
              time: new Date(l.time).toISOString(),
              service: l.service,
              message: l.message,
              traceId: l.traceId,
              metadata: l.metadata,
            }),
          ),
          total: result.total,
        };
      }),
  );
}
