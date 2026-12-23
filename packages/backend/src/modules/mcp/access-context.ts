import { ACCESS_TOKEN_PREFIX, type AccessTokenScope } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { apiKeysService } from '../api-keys/service.js';
import { accessTokensService, type ReachableProject } from '../access-tokens/service.js';
import { assertCapabilityForOrg } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';
import type { CapabilityName } from '../../capabilities/registry.js';
import { isAllowedByAllowlist, normalizeIp } from '../auth/origin-allowlist.js';

export type McpScope = AccessTokenScope;

/** Data kinds a project API key can read through MCP. API keys never write. */
export const API_KEY_SCOPES: McpScope[] = ['logs', 'traces', 'alerts', 'metrics'];

export type McpOwner =
  | { type: 'api_key' }
  | { type: 'organization'; organizationId: string }
  | { type: 'user'; userId: string };

export interface McpAccessContext {
  credential: 'api_key' | 'access_token';
  credentialId: string;
  projects: ReachableProject[];
  scopes: ReadonlySet<McpScope>;
  /** Data kinds this credential may also write. Always empty for API keys. */
  writeScopes: ReadonlySet<McpScope>;
  owner: McpOwner;
  /** Organizations in which this context reaches every non-deleted project. */
  fullOrganizations: ReadonlySet<string>;
}

export type McpAuthResult =
  | { ok: true; context: McpAccessContext }
  | { ok: false; status: 401 | 403; message: string };

/** Error a tool reports back to the agent as a normal tool failure. */
export class McpToolError extends Error {}

const MISSING_CREDENTIALS =
  'Missing credentials: send X-API-Key or Authorization: Bearer with a project API key or an access token';
const INVALID_CREDENTIALS = 'Invalid credentials';
const WRITE_ONLY_KEY = 'This API key is write-only. Create a full-access key, or an access token, to use MCP.';

function fail(status: 401 | 403, message: string): McpAuthResult {
  return { ok: false, status, message };
}

function extractCredential(apiKeyHeader: string | undefined, authorizationHeader: string | undefined): string | null {
  const fromKey = apiKeyHeader?.trim();
  if (fromKey) return fromKey;
  const auth = authorizationHeader?.trim();
  if (!auth) return null;
  const value = auth.replace(/^Bearer\s+/i, '').trim();
  return value || null;
}

/** Organizations whose every non-deleted project is among `projects`. */
async function computeFullOrganizations(projects: ReachableProject[]): Promise<Set<string>> {
  const reached = new Map<string, number>();
  for (const p of projects) reached.set(p.organizationId, (reached.get(p.organizationId) ?? 0) + 1);
  if (reached.size === 0) return new Set();

  const rows = await db
    .selectFrom('projects')
    .select(['organization_id', (eb) => eb.fn.countAll().as('count')])
    .where('organization_id', 'in', [...reached.keys()])
    .where('deleted_at', 'is', null)
    .groupBy('organization_id')
    .execute();

  const full = new Set<string>();
  for (const row of rows) {
    if (Number(row.count) === reached.get(row.organization_id)) full.add(row.organization_id);
  }
  return full;
}

export async function resolveMcpCredential(input: {
  apiKeyHeader: string | undefined;
  authorizationHeader: string | undefined;
  origin: string | undefined;
  ip: string;
}): Promise<McpAuthResult> {
  const credential = extractCredential(input.apiKeyHeader, input.authorizationHeader);
  if (!credential) return fail(401, MISSING_CREDENTIALS);

  if (credential.startsWith(ACCESS_TOKEN_PREFIX)) {
    const token = await accessTokensService.verify(credential);
    if (!token) return fail(401, INVALID_CREDENTIALS);
    const projects = await accessTokensService.resolveProjects(token);
    return {
      ok: true,
      context: {
        credential: 'access_token',
        credentialId: token.id,
        projects,
        scopes: new Set(token.scopes),
        writeScopes: new Set(token.writeScopes),
        owner:
          token.ownerType === 'organization' && token.organizationId
            ? { type: 'organization', organizationId: token.organizationId }
            : { type: 'user', userId: token.userId as string },
        fullOrganizations: await computeFullOrganizations(projects),
      },
    };
  }

  const key = await apiKeysService.verifyApiKey(credential);
  if (!key) {
    // Same as the auth plugin: attribute attempts with a revoked key to its
    // project. The response never discloses that the key was revoked.
    if (credential.startsWith('lp_')) await apiKeysService.recordRevokedKeyAttempt(credential);
    return fail(401, INVALID_CREDENTIALS);
  }

  if (!isAllowedByAllowlist(key.allowedOrigins, input.origin, input.ip)) {
    return fail(
      403,
      `Request origin or IP not in API key allowlist (request IP: ${input.ip ? normalizeIp(input.ip) : 'unknown'})`,
    );
  }

  if (key.type !== 'full') return fail(403, WRITE_ONLY_KEY);

  // The verify cache can outlive a project delete, so the project is loaded here.
  const project = await db
    .selectFrom('projects')
    .select(['id', 'name', 'organization_id'])
    .where('id', '=', key.projectId)
    .where('organization_id', '=', key.organizationId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  const projects: ReachableProject[] = project
    ? [{ id: project.id, name: project.name, organizationId: project.organization_id }]
    : [];

  return {
    ok: true,
    context: {
      credential: 'api_key',
      credentialId: key.id,
      projects,
      scopes: new Set<McpScope>(API_KEY_SCOPES),
      writeScopes: new Set<McpScope>(),
      owner: { type: 'api_key' },
      fullOrganizations: await computeFullOrganizations(projects),
    },
  };
}

/** Project to use for a tool call. Unknown and forbidden ids are indistinguishable. */
export function pickProject(ctx: McpAccessContext, projectId: string | undefined): ReachableProject {
  if (projectId === undefined) {
    if (ctx.projects.length === 1) return ctx.projects[0];
    if (ctx.projects.length === 0) {
      throw new McpToolError('This credential currently reaches no projects.');
    }
    const list = ctx.projects.map((p) => `${p.id} (${p.name})`).join(', ');
    throw new McpToolError(`projectId is required. This credential reaches: ${list}`);
  }
  const found = ctx.projects.find((p) => p.id === projectId);
  if (!found) throw new McpToolError('Project not found or not accessible');
  return found;
}

export function requireScope(ctx: McpAccessContext, scope: McpScope): void {
  if (!ctx.scopes.has(scope)) {
    throw new McpToolError(`This credential does not have the ${scope} data kind`);
  }
}

export function requireWrite(ctx: McpAccessContext, scope: McpScope): void {
  if (!ctx.writeScopes.has(scope)) {
    throw new McpToolError(
      `This credential cannot write ${scope}. Create an access token with read and write for ${scope}.`,
    );
  }
}

/** Ids of the projects of one organization this credential reaches. */
export function reachableProjectIds(ctx: McpAccessContext, organizationId: string): Set<string> {
  return new Set(ctx.projects.filter((p) => p.organizationId === organizationId).map((p) => p.id));
}

/** Organization to use for a tool call, over the distinct organizations of the reachable projects. */
export function pickOrganization(ctx: McpAccessContext, organizationId: string | undefined): string {
  const ids = [...new Set(ctx.projects.map((p) => p.organizationId))];
  if (organizationId === undefined) {
    if (ids.length === 1) return ids[0];
    if (ids.length === 0) throw new McpToolError('This credential currently reaches no organizations.');
    throw new McpToolError(`organizationId is required. This credential reaches: ${ids.join(', ')}`);
  }
  if (!ids.includes(organizationId)) throw new McpToolError('Organization not found or not accessible');
  return organizationId;
}

/** The project asked for, or the whole organization when the credential reaches all of it. */
export function pickReach(
  ctx: McpAccessContext,
  args: { projectId?: string; organizationId?: string },
): { organizationId: string; projectId?: string } {
  if (args.projectId === undefined) {
    const organizationId = pickOrganization(ctx, args.organizationId);
    if (ctx.fullOrganizations.has(organizationId)) return { organizationId };
    const own = ctx.projects.filter((p) => p.organizationId === organizationId);
    if (own.length === 1) return { organizationId, projectId: own[0].id };
  }
  const project = pickProject(ctx, args.projectId);
  return { organizationId: project.organizationId, projectId: project.id };
}

export function requireFullOrganization(ctx: McpAccessContext, organizationId: string, what: string): void {
  if (!ctx.fullOrganizations.has(organizationId)) {
    throw new McpToolError(`${what} needs a credential that reaches every project of the organization`);
  }
}

/** Whether an organization or project scoped item is inside what this credential reaches. */
export function assertItemReachable(
  ctx: McpAccessContext,
  item: { organizationId: string; projectId: string | null },
  what: string,
): void {
  const notFound = new McpToolError(`${what} not found or not accessible`);
  if (!ctx.projects.some((p) => p.organizationId === item.organizationId)) throw notFound;
  if (item.projectId !== null) {
    if (!ctx.projects.some((p) => p.id === item.projectId && p.organizationId === item.organizationId)) throw notFound;
  } else if (!ctx.fullOrganizations.has(item.organizationId)) {
    throw notFound;
  }
}

/**
 * Feature switch gate for a tool. A switched-off feature is reported to the
 * agent as a normal tool failure that says the feature is not enabled, and the
 * tool returns no data.
 */
export async function requireCapability(organizationId: string, capability: CapabilityName): Promise<void> {
  try {
    await assertCapabilityForOrg(organizationId, capability);
  } catch (err) {
    if (err instanceof CapabilityError) throw new McpToolError(err.message);
    throw err;
  }
}
