import { context, type RequestContext } from '@logtide/shared/context';
import { McpToolError } from './access-context.js';

/** Longest from/to window a tool accepts (same cap as the log explorer). */
export { EXPLORER_MAX_RANGE_MS as MAX_RANGE_MS } from '../query/explorer-routes.js';
export const MAX_MESSAGE_CHARS = 2000;
export const MAX_METADATA_JSON_CHARS = 4000;

export interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

export function toolResult(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

export function toolErrorResult(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * Shrinks a log for a list response so one noisy record cannot flood the
 * agent's context. get_log returns the record as stored, never through here.
 */
export function truncateLog<T extends { message: string; metadata?: unknown }>(log: T): T {
  const out: T = { ...log };
  if (out.message.length > MAX_MESSAGE_CHARS) {
    const more = out.message.length - MAX_MESSAGE_CHARS;
    out.message = `${out.message.slice(0, MAX_MESSAGE_CHARS)} ...[truncated, ${more.toLocaleString('en-US')} more chars; call get_log for the full record]`;
  }
  const metadata = out.metadata;
  if (metadata !== undefined && metadata !== null && JSON.stringify(metadata).length > MAX_METADATA_JSON_CHARS) {
    out.metadata = { _truncated: true, keys: Object.keys(metadata as object) };
  }
  return out;
}

/**
 * Runs a read inside the request context of one project, so services and
 * extension hooks (beforeQuery) see the same organization and project as on
 * a REST request.
 */
export function inProject<T>(
  base: RequestContext,
  project: { id: string; organizationId: string },
  fn: () => Promise<T>,
): Promise<T> {
  return context.run({ ...base, organizationId: project.organizationId, projectId: project.id }, fn);
}

/** Same, for a read that spans a whole organization rather than one project. */
export function inOrganization<T>(base: RequestContext, organizationId: string, fn: () => Promise<T>): Promise<T> {
  return context.run({ ...base, organizationId, projectId: null }, fn);
}

/**
 * Runs a tool body. A McpToolError is a normal tool failure the agent can act
 * on; anything else is logged and reported without details.
 */
export async function runTool(name: string, body: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return toolResult(await body());
  } catch (err) {
    if (err instanceof McpToolError) return toolErrorResult(err.message);
    console.error(`[MCP] Tool ${name} failed:`, err);
    return toolErrorResult('Internal error');
  }
}
