import type { FastifyReply, FastifyRequest } from 'fastify';
import type { MetadataFilter, NumericComparison } from '@logtide/shared';
import { resolveQueryProjectId } from '../auth/guards.js';
import { resolveProjectsAccess } from '../auth/verify-project-access.js';
import { MAX_SCOPE_PROJECTS } from '../auth/scope-limits.js';
import { parseAttrFilters } from './attr-filters.js';

/** Query string schema of the filters shared by the list, facets and volume routes. */
export const TRACE_FILTER_QUERY_PROPERTIES = {
  // projectId stays a CSV string, service accepts the CSV form or a repeated key.
  projectId: { type: 'string' },
  service: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, maxItems: 100 }] },
  rootService: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, maxItems: 100 }] },
  // Services a trace passes through, whatever its root; verbatim like rootService.
  touches: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, maxItems: 100 }] },
  error: { type: 'boolean' },
  minDurationMs: { type: 'number', minimum: 0 },
  maxDurationMs: { type: 'number', minimum: 0 },
  operation: { type: 'string', maxLength: 500 },
  operationExact: { type: 'string', maxLength: 500 },
  attr: { type: 'string', maxLength: 4096 },
} as const;

export interface TraceListScope {
  projectIds: string[];
  /** One id as a plain string, several as a list (the shape the reservoir takes). */
  projectId: string | string[];
  service?: string | string[];
  rootService?: string | string[];
  touches?: string | string[];
  error?: boolean;
  from?: Date;
  to?: Date;
  minDurationMs?: number;
  maxDurationMs?: number;
  operation?: string;
  operationExact?: string;
  attributeFilters?: MetadataFilter[];
  /** `duration:>500ms` clauses of the attr param, on the trace duration. */
  durationComparisons?: NumericComparison[];
  /** `spans:>3` clauses of the attr param, on the span count of the trace. */
  spanCountComparisons?: NumericComparison[];
}

type RawServices = string | string[] | undefined;

/** Drops empty values; undefined when nothing is left, a plain string for one value. */
function collapse(values: string[]): string | string[] | undefined {
  if (values.length === 0) return undefined;
  return values.length === 1 ? values[0] : values;
}

/**
 * The legacy `service` param: a single string is a comma list, a repeated key
 * carries verbatim values.
 */
export function parseServiceParam(raw: RawServices): string | string[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') {
    return collapse(raw.split(',').map((s) => s.trim()).filter(Boolean));
  }
  return collapse(raw.filter((s) => s !== ''));
}

/** `rootService`: every value is used verbatim, never split on commas. */
export function parseRootServiceParam(raw: RawServices): string | string[] | undefined {
  if (raw === undefined) return undefined;
  return collapse((typeof raw === 'string' ? [raw] : raw).filter((s) => s !== ''));
}

/**
 * Resolves and authorizes the projects of a request (`projectId` as one id, a
 * comma list or a repeated key): the API key boundary (its own project only),
 * then for a session, in one query (resolveProjectsAccess), access to every
 * id, all of them in one organization, soft-deleted projects left out (403
 * when any id is refused, or nothing is left; 400 above MAX_SCOPE_PROJECTS
 * ids). Sends the 400/403 itself and
 * returns null when the request must stop. One id keeps working as before.
 */
export async function resolveScopeProjects(
  request: FastifyRequest,
  reply: FastifyReply,
  rawProjectId: string | undefined
): Promise<string[] | null> {
  const resolved = await resolveQueryProjectId(request, reply, rawProjectId);
  if (resolved === null) return null; // 403 already sent

  if (!resolved) {
    reply.code(400).send({ error: 'Project context missing - provide projectId query parameter' });
    return null;
  }

  const projectIds: string[] = (Array.isArray(resolved) ? (resolved as string[]) : [String(resolved)])
    .flatMap((value) => value.split(','))
    .map((s) => s.trim())
    .filter(Boolean);

  if (projectIds.length === 0) {
    reply.code(400).send({ error: 'Project context missing - provide projectId query parameter' });
    return null;
  }

  if (projectIds.length > MAX_SCOPE_PROJECTS) {
    reply.code(400).send({ error: `projectId lists at most ${MAX_SCOPE_PROJECTS} projects` });
    return null;
  }

  const user = (request as any).user;
  if (user?.id) {
    const allowed = await resolveProjectsAccess(projectIds, user.id);
    if (!allowed) {
      reply.code(403).send({ error: 'Access denied - you do not have access to this project' });
      return null;
    }
    return allowed;
  }

  return [...new Set(projectIds)];
}

/**
 * Resolves the scope of a list, facets or volume request: attribute filters
 * (400 with `position`), projects (API key boundary, then access for every
 * session project id, 403 on the first denied) and the plain filters. Sends
 * the error response itself and returns null when the request must stop.
 */
export async function parseListScope(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<TraceListScope | null> {
  const query = request.query as {
    projectId?: string;
    service?: RawServices;
    rootService?: RawServices;
    touches?: RawServices;
    error?: boolean;
    from?: string;
    to?: string;
    minDurationMs?: number;
    maxDurationMs?: number;
    operation?: string;
    operationExact?: string;
    attr?: string;
  };

  const attrResult = parseAttrFilters(query.attr, 'trace');
  if (!attrResult.ok) {
    reply.code(400).send({ error: attrResult.error, position: attrResult.position });
    return null;
  }

  const projectIds = await resolveScopeProjects(request, reply, query.projectId);
  if (!projectIds) return null;

  return {
    projectIds,
    projectId: projectIds.length === 1 ? projectIds[0] : projectIds,
    service: parseServiceParam(query.service),
    rootService: parseRootServiceParam(query.rootService),
    touches: parseRootServiceParam(query.touches),
    error: query.error,
    from: query.from ? new Date(query.from) : undefined,
    to: query.to ? new Date(query.to) : undefined,
    minDurationMs: query.minDurationMs,
    maxDurationMs: query.maxDurationMs,
    operation: query.operation || undefined,
    operationExact: query.operationExact || undefined,
    attributeFilters: attrResult.filters,
    durationComparisons: attrResult.durationComparisons,
    spanCountComparisons: attrResult.spanCountComparisons,
  };
}
