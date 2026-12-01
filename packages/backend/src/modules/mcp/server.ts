import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpAccessContext } from './access-context.js';
import { registerProjectTools } from './tools/projects.js';
import { registerLogTools } from './tools/logs.js';
import { registerTraceTools } from './tools/traces.js';
import { registerAlertTools } from './tools/alerts.js';

const packageVersion: string = JSON.parse(
  readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../package.json'), 'utf-8'),
).version;

/** A fresh MCP server exposing only the tools this context's data kinds allow. */
export function buildMcpServer(ctx: McpAccessContext): McpServer {
  const server = new McpServer(
    { name: 'logtide', version: packageVersion },
    {
      instructions:
        'LogTide log management. Read-only. Call list_projects first, then pass a projectId to the other tools ' +
        '(optional when the credential reaches a single project).',
    },
  );
  registerProjectTools(server, ctx);
  registerLogTools(server, ctx);
  registerTraceTools(server, ctx);
  registerAlertTools(server, ctx);
  return server;
}
