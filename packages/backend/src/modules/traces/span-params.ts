import type { FastifyReply, FastifyRequest } from 'fastify';
import type { MetadataFilter, NumericComparison, SpanKind, SpanStatusCode } from '@logtide/shared';
import {
  SPAN_ANALYTICS_MAX_RANGE_MS,
  SPAN_GROUP_ATTRIBUTE_MAX_LENGTH,
  type SpanAggregateOrderBy,
  type SpanGroupDimension,
} from '@logtide/reservoir';
import { parseAttrFilters } from './attr-filters.js';
import { resolveScopeProjects } from './list-params.js';

export const SPAN_KINDS: SpanKind[] = ['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER'];
export const SPAN_STATUSES: SpanStatusCode[] = ['UNSET', 'OK', 'ERROR'];
export const SPAN_ORDER_BY: SpanAggregateOrderBy[] = [
  'count', 'errorCount', 'errorRate', 'avgMs', 'p50Ms', 'p95Ms', 'p99Ms', 'sumMs',
];
export const SPAN_GROUP_FIELDS = ['service', 'operation', 'kind', 'status'] as const;
/** Most group-by dimensions of one aggregate request. */
export const SPAN_GROUP_BY_MAX = 2;

/** Query string schema of the filters every span route shares. */
export const SPAN_FILTER_QUERY_PROPERTIES = {
  projectId: { type: 'string' },
  from: { type: 'string', format: 'date-time' },
  to: { type: 'string', format: 'date-time' },
  // Repeated keys, taken verbatim: a value with a comma is one service.
  service: { type: 'array', items: { type: 'string' }, maxItems: 100 },
  operation: { type: 'string', maxLength: 500 },
  kind: { type: 'array', items: { type: 'string', enum: SPAN_KINDS }, maxItems: SPAN_KINDS.length },
  status: { type: 'array', items: { type: 'string', enum: SPAN_STATUSES }, maxItems: SPAN_STATUSES.length },
  attr: { type: 'string', maxLength: 4096 },
  minDurationMs: { type: 'number', minimum: 0 },
  maxDurationMs: { type: 'number', minimum: 0 },
} as const;

export interface SpanScope {
  /** One id as a plain string, several as a list (the shape the reservoir takes). */
  projectId: string | string[];
  service?: string | string[];
  operation?: string;
  kind?: SpanKind | SpanKind[];
  status?: SpanStatusCode | SpanStatusCode[];
  attributeFilters?: MetadataFilter[];
  minDurationMs?: number;
  maxDurationMs?: number;
  /** `duration:>500ms` clauses of the attr param, on the span duration. */
  durationComparisons?: NumericComparison[];
  from: Date;
  to: Date;
}

function collapse<T>(values: T[] | undefined): T | T[] | undefined {
  if (!values || values.length === 0) return undefined;
  return values.length === 1 ? values[0] : values;
}

/** The scope of a span route that reads one project only. */
export type SingleProjectSpanScope = Omit<SpanScope, 'projectId'> & { projectId: string };

/**
 * Resolves the scope of a span request the way the trace list does: `attr`
 * (400 with `position`), the project boundary and access (403; several ids
 * as a comma list, all of one organization), then the window (400). Sends
 * the error itself and returns null when the request must stop. Spans are
 * scoped by project; an organization id is never read.
 *
 * Without `{ multiProject: true }` the route reads one project: several ids
 * are a 400 and `projectId` is a string.
 */
export async function parseSpanScope(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<SingleProjectSpanScope | null>;
export async function parseSpanScope(
  request: FastifyRequest,
  reply: FastifyReply,
  options: { multiProject: true }
): Promise<SpanScope | null>;
export async function parseSpanScope(
  request: FastifyRequest,
  reply: FastifyReply,
  options: { multiProject?: boolean } = {}
): Promise<SpanScope | null> {
  const query = request.query as {
    projectId?: string;
    from?: string;
    to?: string;
    service?: string | string[];
    operation?: string;
    kind?: SpanKind[];
    status?: SpanStatusCode[];
    attr?: string;
    minDurationMs?: number;
    maxDurationMs?: number;
  };

  const attrResult = parseAttrFilters(query.attr, 'span');
  if (!attrResult.ok) {
    reply.code(400).send({ error: attrResult.error, position: attrResult.position });
    return null;
  }

  const projectIds = await resolveScopeProjects(request, reply, query.projectId);
  if (!projectIds) return null;
  if (projectIds.length !== 1 && !options.multiProject) {
    reply.code(400).send({ error: 'Span queries take one project' });
    return null;
  }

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

  return {
    projectId: projectIds.length === 1 ? projectIds[0] : projectIds,
    service: collapse(
      (Array.isArray(query.service) ? query.service : query.service ? [query.service] : []).filter((s) => s !== '')
    ),
    operation: query.operation || undefined,
    kind: collapse(query.kind),
    status: collapse(query.status),
    attributeFilters: attrResult.filters.length > 0 ? attrResult.filters : undefined,
    minDurationMs: query.minDurationMs,
    maxDurationMs: query.maxDurationMs,
    durationComparisons: attrResult.durationComparisons,
    from,
    to,
  };
}

export type GroupByResult =
  | { ok: true; dimensions: SpanGroupDimension[] }
  | { ok: false; error: string };

/** `service | operation | kind | status | attr:<key>` to reservoir dimensions. */
export function parseGroupByParams(raw: string[] | undefined): GroupByResult {
  const values = raw ?? [];
  if (values.length > SPAN_GROUP_BY_MAX) {
    return { ok: false, error: `groupBy takes at most ${SPAN_GROUP_BY_MAX} dimensions` };
  }
  const dimensions: SpanGroupDimension[] = [];
  for (const value of values) {
    if (value.startsWith('attr:')) {
      const key = value.slice('attr:'.length);
      if (key.length < 1 || key.length > SPAN_GROUP_ATTRIBUTE_MAX_LENGTH) {
        return { ok: false, error: `groupBy attribute keys are 1 to ${SPAN_GROUP_ATTRIBUTE_MAX_LENGTH} characters` };
      }
      dimensions.push({ attribute: key });
    } else if ((SPAN_GROUP_FIELDS as readonly string[]).includes(value)) {
      dimensions.push({ field: value as (typeof SPAN_GROUP_FIELDS)[number] });
    } else {
      return { ok: false, error: `Unknown groupBy value ${value}` };
    }
  }
  return { ok: true, dimensions };
}
