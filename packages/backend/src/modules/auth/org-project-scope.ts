import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../../database/index.js';
import { resolveScopeProjects } from '../traces/list-params.js';
import { MAX_SCOPE_PROJECTS } from './scope-limits.js';

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export { MAX_SCOPE_PROJECTS };

/**
 * The optional `projectId` filter of an organization scoped list (one id, a
 * comma list or a repeated key). Call after the organization membership check.
 * No projectId (missing, empty or only commas) means no project filter, that
 * is every project of the organization (undefined). Every id must be a UUID
 * (400) and belong to the organization (403, nothing is returned): the
 * session access check runs through resolveScopeProjects, then the projects
 * are matched to the organization in one query. Sends the error itself and
 * returns null when the request must stop.
 */
export async function resolveOrgProjectFilter(
  request: FastifyRequest,
  reply: FastifyReply,
  organizationId: string,
  rawProjectId: string | string[] | undefined
): Promise<string[] | undefined | null> {
  const parts = (Array.isArray(rawProjectId) ? rawProjectId : rawProjectId === undefined ? [] : [rawProjectId])
    .flatMap((p) => String(p).split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;

  const ids = [...new Set(parts.map((id) => id.toLowerCase()))];
  if (ids.length > MAX_SCOPE_PROJECTS || ids.some((id) => !CANONICAL_UUID.test(id))) {
    reply.code(400).send({ error: 'projectId must be a list of valid project ids' });
    return null;
  }

  const resolved = await resolveScopeProjects(request, reply, ids.join(','));
  if (!resolved) return null;

  const rows = await db
    .selectFrom('projects')
    .select('id')
    .where('id', 'in', resolved)
    .where('organization_id', '=', organizationId)
    .execute();
  if (rows.length !== resolved.length) {
    reply.code(403).send({ error: 'Project does not belong to this organization' });
    return null;
  }
  return resolved;
}
