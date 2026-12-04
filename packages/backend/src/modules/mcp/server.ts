import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { RequestContext } from '@logtide/shared/context';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpAccessContext } from './access-context.js';
import { registerProjectTools } from './tools/projects.js';
import { registerLogTools } from './tools/logs.js';
import { registerTraceTools } from './tools/traces.js';
import { registerAlertTools } from './tools/alerts.js';
import { registerMetricTools } from './tools/metrics.js';
import { registerOrganizationTools } from './tools/organization.js';
import { registerErrorTools } from './tools/errors.js';
import { registerSessionTools } from './tools/sessions.js';
import { registerMonitoringTools } from './tools/monitoring.js';
import { registerDashboardTools } from './tools/dashboards.js';
import { registerSecurityTools } from './tools/security.js';

const packageVersion: string = JSON.parse(
  readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../package.json'), 'utf-8'),
).version;

/** A fresh MCP server exposing only the tools this context's data kinds allow. */
/**
 * `base` is the request context of the HTTP call; each tool narrows it to the
 * organization and project it reads.
 */
export function buildMcpServer(ctx: McpAccessContext, base: RequestContext): McpServer {
  const server = new McpServer(
    { name: 'logtide', version: packageVersion },
    {
      instructions:
        'LogTide log management. Call list_projects first, then pass a projectId to the other tools ' +
        '(optional when the credential reaches a single project). Write tools appear only when the token allows them.',
    },
  );
  registerProjectTools(server, ctx);
  registerLogTools(server, ctx, base);
  registerTraceTools(server, ctx, base);
  registerAlertTools(server, ctx, base);
  registerMetricTools(server, ctx, base);
  registerOrganizationTools(server, ctx, base);
  registerErrorTools(server, ctx, base);
  registerSessionTools(server, ctx, base);
  registerMonitoringTools(server, ctx, base);
  registerDashboardTools(server, ctx, base);
  registerSecurityTools(server, ctx, base);
  return server;
}
