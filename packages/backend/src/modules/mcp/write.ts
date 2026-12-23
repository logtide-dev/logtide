import { auditLogService } from '../audit-log/service.js';
import type { AuditAction } from '../audit-log/actions.js';
import { OrganizationsService } from '../organizations/service.js';
import { McpToolError, type McpAccessContext } from './access-context.js';

const organizationsService = new OrganizationsService();

export interface McpActor {
  userId: string | null;
  role: 'owner' | 'admin' | 'member';
}

/** Who acts for this credential in an organization. Membership is read live on every call. */
export async function resolveActor(ctx: McpAccessContext, organizationId: string): Promise<McpActor> {
  if (!ctx.projects.some((p) => p.organizationId === organizationId)) {
    throw new McpToolError('Organization not found or not accessible');
  }
  const owner = ctx.owner;
  if (owner.type === 'organization') {
    if (owner.organizationId !== organizationId) throw new McpToolError('Organization not found or not accessible');
    return { userId: null, role: 'admin' };
  }
  if (owner.type === 'user') {
    const role = await organizationsService.getMemberRole(organizationId, owner.userId);
    if (!role) throw new McpToolError('Organization not found or not accessible');
    return { userId: owner.userId, role };
  }
  throw new McpToolError('API keys cannot write');
}

/** Whether scores of people and the names behind them may be told: owners, admins and tokens of the organization. */
export async function credentialSeesPeople(ctx: McpAccessContext, organizationId: string): Promise<boolean> {
  return ctx.owner.type !== 'api_key' && (await resolveActor(ctx, organizationId)).role !== 'member';
}

export function requireAdmin(actor: McpActor, what: string): void {
  if (actor.role === 'member') throw new McpToolError(`${what} needs an organization owner or admin`);
}

export function requireUser(actor: McpActor, what: string): string {
  if (!actor.userId) throw new McpToolError(`${what} is available to personal access tokens only`);
  return actor.userId;
}

export async function recordMcpWrite(
  ctx: McpAccessContext,
  actor: McpActor,
  entry: {
    organizationId: string;
    action: AuditAction;
    resourceType: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  // Awaited like the REST routes do; record() swallows its own failures.
  await auditLogService.record({
    action: entry.action,
    target: { type: entry.resourceType, id: entry.resourceId },
    organizationId: entry.organizationId,
    actor: actor.userId ? { type: 'user', id: actor.userId } : { type: 'system', id: null },
    metadata: { ...entry.metadata, via: 'mcp', accessTokenId: ctx.credentialId },
  });
}

const WRITE_LIMIT = 30;
const WRITE_WINDOW_MS = 60_000;
const writeLog = new Map<string, number[]>();

/** In-process sliding window: 30 writes per minute per credential. */
export function checkWriteRate(ctx: McpAccessContext, now: number = Date.now()): void {
  const recent = (writeLog.get(ctx.credentialId) ?? []).filter((t) => now - t < WRITE_WINDOW_MS);
  if (recent.length >= WRITE_LIMIT) {
    writeLog.set(ctx.credentialId, recent);
    throw new McpToolError('Write rate limit reached, retry in a minute');
  }
  recent.push(now);
  writeLog.set(ctx.credentialId, recent);
}
