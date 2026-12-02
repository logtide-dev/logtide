import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpAccessContext } from '../access-context.js';
import { runTool } from '../output.js';

export function registerProjectTools(server: McpServer, ctx: McpAccessContext): void {
  server.registerTool(
    'list_projects',
    {
      description:
        'List the projects this credential can read, with the kinds of data it may query (dataKinds) and write (writableDataKinds). ' +
        'Call this first: other tools take a projectId taken from this list. ' +
        'When the credential reaches exactly one project, projectId can be omitted elsewhere.',
      annotations: { readOnlyHint: true },
    },
    () =>
      runTool('list_projects', async () => ({
        projects: ctx.projects.map((p) => ({ id: p.id, name: p.name, organizationId: p.organizationId })),
        dataKinds: [...ctx.scopes].sort(),
        writableDataKinds: [...ctx.writeScopes].sort(),
      })),
  );
}
