import { z } from 'zod';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { notificationChannelsService } from '../../notification-channels/service.js';
import { OrganizationsService } from '../../organizations/service.js';
import { McpToolError, pickOrganization, type McpAccessContext } from '../access-context.js';
import { inOrganization, runTool } from '../output.js';
import { toChannelView } from '../views/channels.js';

const organizationsService = new OrganizationsService();

const organizationIdArg = z
  .string()
  .uuid({ message: 'organizationId must be a UUID' })
  .optional()
  .describe('Organization id (from list_projects). Optional when the credential reaches a single organization.');

/** Channels are listed with the alerts kind, or with write on security (enable_detection_pack needs channel ids). */
function canListChannels(ctx: McpAccessContext): boolean {
  return ctx.scopes.has('alerts') || ctx.writeScopes.has('security');
}

export function registerOrganizationTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  // Reaching at least one project of the organization is enough for both tools:
  // channel and member names are organization-level, not project data.
  // Detection packs take channel ids too, so a credential that may write security sees the channels as well.
  if (canListChannels(ctx)) {
    server.registerTool(
      'list_notification_channels',
      {
        description:
          'List the notification channels of an organization (id, name, type, enabled). ' +
          'Webhook URLs, routing keys and email recipients are never shown.',
        inputSchema: { organizationId: organizationIdArg },
        annotations: { readOnlyHint: true },
      },
      (args) =>
        runTool('list_notification_channels', async () => {
          if (!canListChannels(ctx)) throw new McpToolError('This credential does not have the alerts data kind');
          const organizationId = pickOrganization(ctx, args.organizationId);
          const channels = await inOrganization(base, organizationId, () =>
            notificationChannelsService.getChannels(organizationId),
          );
          return { channels: channels.map(toChannelView) };
        }),
    );
  }

  if (ctx.writeScopes.size > 0) {
    server.registerTool(
      'list_members',
      {
        description:
          'List the members of an organization (id, name, role), for assigning work. Email addresses are never shown.',
        inputSchema: { organizationId: organizationIdArg },
        annotations: { readOnlyHint: true },
      },
      (args) =>
        runTool('list_members', async () => {
          const organizationId = pickOrganization(ctx, args.organizationId);
          const members = await inOrganization(base, organizationId, () =>
            organizationsService.listMemberSummaries(organizationId),
          );
          return { members: members.map((m) => ({ id: m.id, name: m.name, role: m.role })) };
        }),
    );
  }
}
