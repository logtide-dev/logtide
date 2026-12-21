import type { FastifyReply, FastifyRequest } from 'fastify';
import { SPAN_ANALYTICS_MAX_RANGE_MS } from '@logtide/reservoir';
import { resolveScopeProjects } from './list-params.js';

/** The projects, window and services of a conversations request. */
export interface ConversationScope {
  /** Every authorized project id, in request order. */
  projectIds: string[];
  /** One id as a plain string, several as a list (the shape the reservoir takes). */
  projectId: string | string[];
  service?: string | string[];
  from: Date;
  to: Date;
}

/**
 * Resolves the scope of a conversations request: the projects (one id or a
 * comma-separated list; the API key boundary, then access for every session
 * project id in one query, 403 when any is denied), then the window (400).
 * One conversation spans the projects read. Sends the error itself and
 * returns null when the request must stop.
 */
export async function parseConversationScope(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<ConversationScope | null> {
  const query = request.query as { projectId?: string; from?: string; to?: string; service?: string | string[] };

  const projectIds = await resolveScopeProjects(request, reply, query.projectId);
  if (!projectIds) return null;

  const from = query.from ? new Date(query.from) : null;
  const to = query.to ? new Date(query.to) : null;
  if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    reply.code(400).send({ error: 'from and to are required' });
    return null;
  }
  if (from.getTime() > to.getTime()) {
    reply.code(400).send({ error: 'from must not be after to' });
    return null;
  }
  if (to.getTime() - from.getTime() > SPAN_ANALYTICS_MAX_RANGE_MS) {
    reply.code(400).send({ error: 'The time range can be at most 31 days' });
    return null;
  }

  const services = (Array.isArray(query.service) ? query.service : query.service ? [query.service] : []).filter((s) => s !== '');
  const unique = [...new Set(projectIds)];
  return {
    projectIds: unique,
    projectId: unique.length === 1 ? unique[0] : unique,
    service: services.length === 0 ? undefined : services.length === 1 ? services[0] : services,
    from,
    to,
  };
}
