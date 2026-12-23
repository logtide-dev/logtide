/**
 * REST surface of the incidents of every source. `/api/v1/incidents` is the
 * canonical base; `/api/v1/siem/incidents` registers the same handlers as an
 * alias (default sort `created_at`), see `siem/routes.ts`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  INCIDENT_BULK_ACTIONS,
  INCIDENT_BULK_MAX_IDS,
  INCIDENT_EXTERNAL_REF_MAX,
  INCIDENT_PRIORITIES,
  TLP_LEVELS,
  INCIDENT_SORT_KEYS,
  INCIDENT_SOURCES,
  INCIDENT_STATUSES,
  SEVERITIES,
  type IncidentBulkResult,
  type IncidentDetailResponse,
  type IncidentListItem,
  type IncidentSortKey,
  createExceptionSchema,
  withoutNames,
} from '@logtide/shared';
import { hiddenNames } from './hidden-names.js';
import {
  assertNotAboutPerson,
  errorForMembers,
  hiddenIncidentsFor,
  historyForMembers,
  incidentsForMembers,
  PERSON_DETECTIONS_NOTE,
  seesPeople,
} from './people.js';
import { riskAccounts } from '../siem/risk/account.js';
import { USER_RISK_TITLE, userRiskIncidents } from '../siem/risk/outgoing.js';
import { auditTargetOf, findSources } from '../siem/detection-source-lookup.js';
import { db } from '../../database/index.js';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { auditLogService } from '../audit-log/service.js';
import type { AuditAction } from '../audit-log/actions.js';
import { SiemService } from '../siem/service.js';
import { projectsService } from '../projects/service.js';
import { listDetections, summarizeIncident } from '../siem/detections-query.js';
import { enrichmentService } from '../siem/enrichment-service.js';
import { PROPOSED_RULES, proposeExceptions, withExceptions } from '../siem/exception-tools.js';
import { muteEffectOf } from '../siem/mute-effect.js';
import { flushNotices } from '../siem/grouping/notify.js';
import { addDetections, createFromDetections, mergeIncidents } from '../siem/incident-actions.js';
import { incidentsService } from './service.js';
import { CSV_MAX_ROWS, incidentsCsv } from './csv.js';
import { metricIncidentDetail } from '../alerts/incident-detail.js';
import { listParam } from './query-params.js';
import { IncidentError, type IncidentListFilters } from './types.js';

const siemService = new SiemService(db);
const organizationsService = new OrganizationsService();

export interface IncidentRouteOptions {
  basePath: '/api/v1/incidents' | '/api/v1/siem/incidents';
  defaultSort: IncidentSortKey;
}

const ASSIGNEE_KEYWORDS = ['me', 'unassigned', 'anyone'] as const;

/**
 * The titles as they may leave: as in the notices, without the names a RED
 * incident is about and without the person a risk score opened it for.
 */
async function withOutsideTitles<T extends { id: string; title: string; tlp?: string | null }>(
  organizationId: string,
  incidents: T[]
): Promise<T[]> {
  const open = incidents.filter((i) => i.tlp !== 'RED');
  const names = await hiddenNames(organizationId, open.map((i) => i.title));
  const scored = await userRiskIncidents(organizationId, open.map((i) => i.id));
  return incidents.map((i) =>
    i.tlp === 'RED' ? i : { ...i, title: scored.has(i.id) ? USER_RISK_TITLE : withoutNames(i.title, names) }
  );
}

/**
 * Incidents as the caller may read them right now: owners and admins also get
 * whom a risk score opened one for, members nothing that leads there.
 */
async function forReader(
  request: FastifyRequest,
  organizationId: string,
  incidents: IncidentListItem[]
): Promise<IncidentListItem[]> {
  const ids = incidents.filter((i) => i.source === 'sigma').map((i) => i.id);
  if (ids.length === 0) return incidents;
  if (!(await seesPeople(organizationId, currentUser(request).id))) return incidentsForMembers(organizationId, incidents);
  const accounts = await riskAccounts(organizationId, ids);
  return incidents.map((i) => (accounts.has(i.id) ? { ...i, riskAccount: accounts.get(i.id) } : i));
}

async function itemForReader(request: FastifyRequest, organizationId: string, id: string): Promise<IncidentListItem | null> {
  const incident = await incidentsService.getItem(id, organizationId);
  return incident && (await forReader(request, organizationId, [incident]))[0];
}

/** Members read of an incident about a person only how many detections it has. */
async function detectionsWithheld(request: FastifyRequest, organizationId: string, id: string): Promise<boolean> {
  if ((await userRiskIncidents(organizationId, [id])).size === 0) return false;
  return !(await seesPeople(organizationId, currentUser(request).id));
}

const listQuerySchema = z.object({
  organizationId: z.string().guid(),
  projectId: listParam(z.string().guid()),
  status: listParam(z.enum(INCIDENT_STATUSES)),
  source: listParam(z.enum(INCIDENT_SOURCES)),
  severity: listParam(z.enum(SEVERITIES)),
  assignee: z.union([z.enum(ASSIGNEE_KEYWORDS), z.string().guid()]).optional(),
  assigneeId: z.string().guid().optional(),
  ruleId: z.string().guid().optional(),
  service: z.string().min(1).max(255).optional(),
  technique: z.string().min(1).max(255).optional(),
  priority: listParam(z.enum(INCIDENT_PRIORITIES)),
  tlp: listParam(z.enum([...TLP_LEVELS, 'none'])),
  q: z.string().trim().max(200).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  sort: z.enum(INCIDENT_SORT_KEYS).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const idParamsSchema = z.object({ id: z.string().guid() });
const orgQuerySchema = z.object({ organizationId: z.string().guid() });

const patchBodySchema = z.object({
  organizationId: z.string().guid(),
  status: z.enum(INCIDENT_STATUSES).optional(),
  assigneeId: z.string().guid().nullable().optional(),
  severity: z.enum(SEVERITIES).optional(),
  title: z.string().min(1).max(500).optional(),
  description: z.string().max(10000).optional(),
  priority: z.enum(INCIDENT_PRIORITIES).nullable().optional(),
  tlp: z.enum(TLP_LEVELS).nullable().optional(),
  caseReference: z.string().max(INCIDENT_EXTERNAL_REF_MAX).nullable().optional(),
});

const bulkBodySchema = z
  .object({
    organizationId: z.string().guid(),
    ids: z.array(z.string().guid()).min(1).max(INCIDENT_BULK_MAX_IDS),
    action: z.enum(INCIDENT_BULK_ACTIONS),
    assigneeId: z.string().guid().nullable().optional(),
    severity: z.enum(SEVERITIES).optional(),
  })
  .refine((b) => b.action !== 'severity' || b.severity !== undefined, {
    message: 'severity is required for the severity action',
    path: ['severity'],
  })
  .refine((b) => b.action !== 'assign' || b.assigneeId !== undefined, {
    message: 'assigneeId is required for the assign action',
    path: ['assigneeId'],
  });

const commentBodySchema = z.object({
  organizationId: z.string().guid(),
  comment: z.string().min(1).max(10000),
});

const ENTITY_TYPES = ['ip', 'user', 'host', 'service'] as const;
const DETECTIONS_PER_PAGE = 50;

/** Detections by id, or rows of the grouped list sent back as they came. */
const selectionShape = {
  detectionEventIds: z.array(z.string().guid()).max(500).optional(),
  detectionGroups: z
    .array(
      z.object({
        ruleId: z.string().guid().optional(),
        sigmaRuleId: z.string().guid().nullish(),
        projectId: z.string().guid().nullable(),
        service: z.string().max(255),
        severity: z.enum(SEVERITIES),
        entity: z.object({ type: z.enum(ENTITY_TYPES), value: z.string().max(500) }).nullable(),
        incidentId: z.string().guid().nullable(),
        from: z.string().datetime({ offset: true }),
        to: z.string().datetime({ offset: true }),
      })
      .refine((g) => !!(g.ruleId ?? g.sigmaRuleId), { message: 'ruleId is required', path: ['ruleId'] })
    )
    .max(50)
    .optional(),
  /** Take detections out of the open incident they are in. */
  move: z.boolean().optional(),
};
const hasSelection = (b: { detectionEventIds?: unknown[]; detectionGroups?: unknown[] }) =>
  (b.detectionEventIds?.length ?? 0) + (b.detectionGroups?.length ?? 0) > 0;

const createBodySchema = z
  .object({
    organizationId: z.string().guid(),
    projectId: z.string().guid().optional(),
    title: z.string().min(1).max(500).optional(),
    description: z.string().max(10000).optional(),
    severity: z.enum(SEVERITIES).optional(),
    status: z.enum(INCIDENT_STATUSES).optional(),
    assigneeId: z.string().guid().optional(),
    traceId: z.string().guid().optional(),
    ...selectionShape,
  })
  .refine((b) => hasSelection(b) || (b.title !== undefined && b.severity !== undefined), {
    message: 'title and severity are required without detections',
    path: ['title'],
  });

const addBodySchema = z
  .object({ organizationId: z.string().guid(), ...selectionShape })
  .refine(hasSelection, { message: 'Choose at least one detection', path: ['detectionEventIds'] });

const mergeBodySchema = z.object({ organizationId: z.string().guid(), otherIncidentId: z.string().guid() });

const incidentDetectionsQuerySchema = orgQuerySchema.extend({
  ruleId: listParam(z.string().guid()),
  /** Nothing newer, so that pages do not shift while detections arrive. */
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(DETECTIONS_PER_PAGE),
  offset: z.coerce.number().int().min(0).default(0),
});

const falsePositiveBodySchema = z.object({
  organizationId: z.string().guid(),
  /** Empty = just mark: the rules of the incident stay silent for its keys for 24 hours. */
  exceptions: z
    .array(
      createExceptionSchema.extend({ ruleId: z.string().guid() })
    )
    .max(PROPOSED_RULES)
    .default([]),
});

const READ_LIMIT = { rateLimit: { max: 60, timeWindow: '1 minute' } };
const WRITE_LIMIT = { rateLimit: { max: 30, timeWindow: '1 minute' } };
const BULK_LIMIT = { rateLimit: { max: 20, timeWindow: '1 minute' } };

function currentUser(request: FastifyRequest): { id: string; email: string } {
  // `authenticate` runs as onRequest on every route below.
  return request.user!;
}

/** Sends 403 and returns false unless the caller is a member of the organization. */
async function requireMember(
  request: FastifyRequest,
  reply: FastifyReply,
  organizationId: string
): Promise<boolean> {
  const role = await organizationsService.getMemberRole(organizationId, currentUser(request).id);
  if (role === null) {
    await reply.status(403).send({ error: 'You are not a member of this organization' });
    return false;
  }
  return true;
}

/**
 * ZodError -> 400, IncidentError -> its status with `{ error, code }`, any
 * other error carrying a numeric `statusCode` (e.g. CapabilityError) goes to
 * the global handler, everything else -> 500 with `fallback`.
 */
async function handleError(error: unknown, request: FastifyRequest, reply: FastifyReply, fallback: string) {
  if (error instanceof z.ZodError) {
    return reply.status(400).send({ error: 'Validation error', details: error.issues });
  }
  if (error instanceof IncidentError) {
    error = await errorForReader(error, request);
  }
  if (error instanceof IncidentError) {
    return reply.status(error.statusCode).send({ error: error.message, code: error.code, ...error.details });
  }
  if (typeof (error as { statusCode?: unknown } | null)?.statusCode === 'number') {
    throw error;
  }
  request.log.error({ err: error }, fallback);
  return reply.status(500).send({ error: fallback });
}

async function errorForReader(error: IncidentError, request: FastifyRequest): Promise<IncidentError> {
  if (Object.keys(error.details).length === 0) return error;
  // Both were checked before the service could refuse.
  const { organizationId } = orgQuerySchema.parse(request.body ?? request.query);
  if (await seesPeople(organizationId, currentUser(request).id)) return error;
  return errorForMembers(organizationId, (request.params as { id?: string }).id ?? null, error);
}

function auditActor(request: FastifyRequest) {
  const user = currentUser(request);
  return { type: 'user' as const, id: user.id, label: user.email };
}

async function listFilters(
  request: FastifyRequest,
  query: z.infer<typeof listQuerySchema>,
  defaultSort: IncidentSortKey
): Promise<IncidentListFilters> {
  let assigneeId: string | null | undefined;
  const assignee = query.assignee ?? query.assigneeId;
  if (assignee === 'me') {
    assigneeId = currentUser(request).id;
  } else if (assignee === 'unassigned') {
    assigneeId = null;
  } else if (assignee === 'anyone' || assignee === undefined) {
    assigneeId = undefined;
  } else {
    await incidentsService.assertAssignableUser(query.organizationId, assignee);
    assigneeId = assignee;
  }

  return {
    organizationId: query.organizationId,
    projectIds: query.projectId,
    status: query.status,
    source: query.source,
    severity: query.severity,
    priority: query.priority,
    tlp: query.tlp,
    search: query.q || undefined,
    createdFrom: query.from ? new Date(query.from) : undefined,
    createdTo: query.to ? new Date(query.to) : undefined,
    assigneeId,
    service: query.service,
    technique: query.technique,
    ruleId: query.ruleId,
    hidden: query.ruleId ? await hiddenIncidentsFor(query.organizationId, currentUser(request).id) : undefined,
    sort: query.sort ?? defaultSort,
    order: query.order ?? 'desc',
    limit: query.limit,
    offset: query.offset,
  };
}

/** Registers the incident handlers under `opts.basePath` (absolute paths, no hooks added). */
export function registerIncidentRoutes(fastify: FastifyInstance, opts: IncidentRouteOptions): void {
  const base = opts.basePath;

  fastify.get(base, { config: READ_LIMIT }, async (request, reply) => {
    try {
      const query = listQuerySchema.parse(request.query);
      if (!(await requireMember(request, reply, query.organizationId))) return reply;

      const page = await incidentsService.list(await listFilters(request, query, opts.defaultSort));
      return reply.send({ ...page, incidents: await forReader(request, query.organizationId, page.incidents) });
    } catch (error) {
      return handleError(error, request, reply, 'Failed to list incidents');
    }
  });

  // The whole filtered list, not only the page on screen.
  fastify.get(`${base}/export`, { config: BULK_LIMIT }, async (request, reply) => {
    try {
      const query = listQuerySchema.parse(request.query);
      const { organizationId } = query;
      if (!(await requireMember(request, reply, organizationId))) return reply;

      const filters = await listFilters(request, query, opts.defaultSort);
      const { incidents, total } = await incidentsService.list({ ...filters, limit: CSV_MAX_ROWS, offset: 0 });
      await auditLogService.record({
        action: 'data.exported',
        target: { type: 'incident', id: null },
        organizationId,
        actor: auditActor(request),
        metadata: { format: 'csv', rows: incidents.length, total },
      });
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="incidents-${new Date().toISOString().slice(0, 10)}.csv"`)
        .header('x-total-count', String(total))
        .send(incidentsCsv(await withOutsideTitles(organizationId, incidents)));
    } catch (error) {
      return handleError(error, request, reply, 'Failed to export incidents');
    }
  });

  fastify.post(base, { config: BULK_LIMIT }, async (request, reply) => {
    try {
      const body = createBodySchema.parse(request.body);
      const { organizationId } = body;
      if (!(await requireMember(request, reply, organizationId))) return reply;
      if (body.projectId && !(await projectsService.projectBelongsToOrg(body.projectId, organizationId))) {
        return reply.status(404).send({ error: 'Project not found' });
      }
      if (body.assigneeId) await incidentsService.assertAssignableUser(organizationId, body.assigneeId);

      const userId = currentUser(request).id;
      let id: string;
      if (hasSelection(body)) {
        id = await createFromDetections(
          {
            organizationId,
            detectionIds: body.detectionEventIds,
            groups: body.detectionGroups,
            hidden: await hiddenIncidentsFor(organizationId, userId),
            move: body.move,
            projectId: body.projectId,
            title: body.title,
            description: body.description,
            severity: body.severity,
            assigneeId: body.assigneeId,
          },
          { userId }
        );
        await siemService.enrichIncidentIpData(id, enrichmentService, organizationId);
        // Still waiting if this fails: the recovery job sends it.
        await flushNotices(organizationId).catch((err) => request.log.error({ err }, 'Incident notice not queued'));
      } else {
        const created = await siemService.createIncident(
          {
            source: 'manual',
            organizationId,
            projectId: body.projectId,
            title: body.title!,
            description: body.description,
            severity: body.severity!,
            status: body.status,
            assigneeId: body.assigneeId,
            traceId: body.traceId,
          },
          userId
        );
        id = created.id;
      }
      await auditLogService.record({
        action: 'incident.created',
        target: { type: 'incident', id },
        organizationId,
        actor: auditActor(request),
      });
      return reply.status(201).send(await itemForReader(request, organizationId, id));
    } catch (error) {
      return handleError(error, request, reply, 'Failed to create incident');
    }
  });

  fastify.get(`${base}/:id/detections`, { config: READ_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const query = incidentDetectionsQuerySchema.parse(request.query);
      const { organizationId } = query;
      if (!(await requireMember(request, reply, organizationId))) return reply;
      const incident = await incidentsService.getItem(id, organizationId);
      if (!incident) return reply.status(404).send({ error: 'Incident not found' });
      if (await detectionsWithheld(request, organizationId, id)) {
        // The same count whatever the filters: they would tell what is in it.
        return reply.send({ detections: [], total: incident.detectionCount, withheld: PERSON_DETECTIONS_NOTE });
      }
      return reply.send(
        await listDetections(
          { organizationId, incidentId: id, ruleIds: query.ruleId, to: query.to },
          { limit: query.limit, offset: query.offset }
        )
      );
    } catch (error) {
      return handleError(error, request, reply, 'Failed to get detections');
    }
  });

  fastify.post(`${base}/:id/detections`, { config: WRITE_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const body = addBodySchema.parse(request.body);
      const { organizationId } = body;
      if (!(await requireMember(request, reply, organizationId))) return reply;
      const added = await addDetections(
        id,
        {
          organizationId,
          detectionIds: body.detectionEventIds,
          groups: body.detectionGroups,
          hidden: await hiddenIncidentsFor(organizationId, currentUser(request).id),
          move: body.move,
        },
        { userId: currentUser(request).id }
      );
      if (added === null) return reply.status(404).send({ error: 'Incident not found' });
      if (added > 0) {
        await siemService.enrichIncidentIpData(id, enrichmentService, organizationId);
        await auditLogService.record({
          action: 'incident.updated',
          target: { type: 'incident', id },
          organizationId,
          actor: auditActor(request),
          metadata: { detectionsAdded: added },
        });
      }
      return reply.send({ added, incident: await itemForReader(request, organizationId, id) });
    } catch (error) {
      return handleError(error, request, reply, 'Failed to add detections');
    }
  });

  fastify.post(`${base}/:id/merge`, { config: WRITE_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const { organizationId, otherIncidentId } = mergeBodySchema.parse(request.body);
      if (!(await requireMember(request, reply, organizationId))) return reply;
      if (!(await seesPeople(organizationId, currentUser(request).id))) {
        await assertNotAboutPerson(organizationId, [id, otherIncidentId]);
      }
      const merged = await mergeIncidents(organizationId, [id, otherIncidentId], { userId: currentUser(request).id });
      if (!merged) return reply.status(404).send({ error: 'Incident not found' });
      await auditLogService.record({
        action: 'incident.merged',
        target: { type: 'incident', id: merged.targetId },
        organizationId,
        actor: auditActor(request),
        metadata: { absorbedIncidentId: merged.absorbedId },
      });
      return reply.send({
        incident: await itemForReader(request, organizationId, merged.targetId),
        absorbedIncidentId: merged.absorbedId,
      });
    } catch (error) {
      return handleError(error, request, reply, 'Failed to merge incidents');
    }
  });

  // What the false positive dialog shows; nothing changes until the POST.
  fastify.get(`${base}/:id/false-positive`, { config: READ_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const { organizationId } = orgQuerySchema.parse(request.query);
      if (!(await requireMember(request, reply, organizationId))) return reply;
      if (!(await incidentsService.getItem(id, organizationId))) {
        return reply.status(404).send({ error: 'Incident not found' });
      }
      if (await detectionsWithheld(request, organizationId, id)) {
        return reply.send({ proposals: [], withheld: PERSON_DETECTIONS_NOTE });
      }
      return reply.send({ proposals: await proposeExceptions(organizationId, id) });
    } catch (error) {
      return handleError(error, request, reply, 'Failed to propose exceptions');
    }
  });

  fastify.post(`${base}/:id/false-positive`, { config: BULK_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const { organizationId, exceptions } = falsePositiveBodySchema.parse(request.body);
      if (!(await requireMember(request, reply, organizationId))) return reply;
      const userId = currentUser(request).id;
      if (exceptions.length > 0 && !(await organizationsService.isOwnerOrAdmin(organizationId, userId))) {
        return reply.status(403).send({ error: 'Only organization owners and admins can change exceptions' });
      }
      if (!(await incidentsService.getItem(id, organizationId))) {
        return reply.status(404).send({ error: 'Incident not found' });
      }
      const ruleIds = [...new Set(exceptions.map((e) => e.ruleId))];
      const known = await findSources(organizationId, ruleIds);
      if (known.size !== ruleIds.length) return reply.status(404).send({ error: 'Rule not found' });

      const result = await withExceptions(organizationId, userId, exceptions, async (created) => ({
        incident: await incidentsService.update(id, organizationId, { status: 'false_positive' }, userId, {
          mute: created.length === 0,
        }),
        exceptions: created,
      }));
      await auditLogService.record({
        action: 'incident.status_changed',
        target: { type: 'incident', id },
        organizationId,
        actor: auditActor(request),
        metadata: { status: 'false_positive', exceptions: result.exceptions.length },
      });
      for (const exception of result.exceptions) {
        await auditLogService.record({
          action: 'rule.updated',
          target: { type: auditTargetOf(exception.sourceKind), id: exception.ruleId },
          organizationId,
          actor: auditActor(request),
          metadata: { exception: 'added', exceptionId: exception.id, incidentId: id },
        });
      }
      const [incident] = result.incident ? await forReader(request, organizationId, [result.incident]) : [null];
      return reply.send({ ...result, incident });
    } catch (error) {
      return handleError(error, request, reply, 'Failed to mark the incident as false positive');
    }
  });

  fastify.post(`${base}/bulk`, { config: BULK_LIMIT }, async (request, reply) => {
    try {
      const body = bulkBodySchema.parse(request.body);
      if (!(await requireMember(request, reply, body.organizationId))) return reply;

      const { changedIds, ...result } = await incidentsService.bulk({
        organizationId: body.organizationId,
        ids: body.ids,
        action: body.action,
        assigneeId: body.assigneeId,
        severity: body.severity,
        actorId: currentUser(request).id,
      });

      const action: AuditAction =
        body.action === 'assign' || body.action === 'severity' ? 'incident.updated' : 'incident.status_changed';
      for (const id of changedIds) {
        await auditLogService.record({
          action,
          target: { type: 'incident', id },
          organizationId: body.organizationId,
          actor: auditActor(request),
          metadata: { bulk: true, action: body.action, ...(body.severity && { severity: body.severity }) },
        });
      }

      const response: IncidentBulkResult = result;
      return reply.send(response);
    } catch (error) {
      return handleError(error, request, reply, 'Failed to update incidents');
    }
  });

  fastify.get(`${base}/:id`, { config: READ_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const { organizationId } = orgQuerySchema.parse(request.query);
      if (!(await requireMember(request, reply, organizationId))) return reply;

      const withheld = await detectionsWithheld(request, organizationId, id);
      const seesAll = await seesPeople(organizationId, currentUser(request).id);
      const [incident, detections, detectionSummary, mute, comments, history, sourceEvents] = await Promise.all([
        incidentsService.getItem(id, organizationId),
        withheld ? [] : siemService.getIncidentDetections(id, organizationId, DETECTIONS_PER_PAGE),
        withheld ? undefined : summarizeIncident(organizationId, id),
        withheld ? null : muteEffectOf(organizationId, id),
        incidentsService.listComments(id, organizationId),
        incidentsService.listHistory(id, organizationId),
        incidentsService.listSourceEvents(id, organizationId),
      ]);
      if (!incident) {
        return reply.status(404).send({ error: 'Incident not found' });
      }

      const metricAlert = await metricIncidentDetail(
        {
          organizationId,
          source: incident.source,
          status: incident.status,
          alertRuleId: incident.alertRuleId,
          title: incident.sourceRef?.name ?? incident.title,
        },
        sourceEvents ?? []
      );

      const texts = [incident.title, incident.description ?? ''];
      const withheldNames = (await hiddenNames(organizationId, texts)).filter((name) =>
        texts.some((text) => withoutNames(text, [name]) !== text)
      );

      const response: IncidentDetailResponse = {
        incident: (await forReader(request, organizationId, [incident]))[0],
        ...(withheldNames.length > 0 && { withheldNames }),
        detections,
        ...(withheld
          ? { detectionsWithheld: { reason: PERSON_DETECTIONS_NOTE, count: incident.detectionCount } }
          : { detectionSummary, ...(incident.source === 'sigma' && { mute }) }),
        comments: comments ?? [],
        history: seesAll ? (history ?? []) : await historyForMembers(organizationId, id, history ?? []),
        sourceEvents: sourceEvents ?? [],
        ...(metricAlert && { metricAlert }),
      };
      return reply.send(response);
    } catch (error) {
      return handleError(error, request, reply, 'Failed to get incident');
    }
  });

  fastify.patch(`${base}/:id`, { config: WRITE_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const body = patchBodySchema.parse(request.body);
      if (!(await requireMember(request, reply, body.organizationId))) return reply;

      const incident = await incidentsService.update(
        id,
        body.organizationId,
        {
          status: body.status,
          assigneeId: body.assigneeId,
          severity: body.severity,
          title: body.title,
          description: body.description,
          priority: body.priority,
          tlp: body.tlp,
          caseReference: body.caseReference,
        },
        currentUser(request).id
      );
      if (!incident) {
        return reply.status(404).send({ error: 'Incident not found' });
      }

      await auditLogService.record({
        action: body.status ? 'incident.status_changed' : 'incident.updated',
        target: { type: 'incident', id },
        organizationId: body.organizationId,
        actor: auditActor(request),
        metadata: {
          status: body.status,
          severity: body.severity,
          assigneeId: body.assigneeId,
          priority: body.priority,
          tlp: body.tlp,
        },
      });

      return reply.send((await forReader(request, body.organizationId, [incident]))[0]);
    } catch (error) {
      return handleError(error, request, reply, 'Failed to update incident');
    }
  });

  fastify.get(`${base}/:id/comments`, { config: READ_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const { organizationId } = orgQuerySchema.parse(request.query);
      if (!(await requireMember(request, reply, organizationId))) return reply;

      const comments = await incidentsService.listComments(id, organizationId);
      if (!comments) {
        return reply.status(404).send({ error: 'Incident not found' });
      }
      return reply.send({ comments });
    } catch (error) {
      return handleError(error, request, reply, 'Failed to get comments');
    }
  });

  fastify.post(`${base}/:id/comments`, { config: WRITE_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const body = commentBodySchema.parse(request.body);
      if (!(await requireMember(request, reply, body.organizationId))) return reply;

      const comment = await incidentsService.addComment({
        incidentId: id,
        organizationId: body.organizationId,
        userId: currentUser(request).id,
        comment: body.comment,
      });
      if (!comment) {
        return reply.status(404).send({ error: 'Incident not found' });
      }
      return reply.status(201).send(comment);
    } catch (error) {
      return handleError(error, request, reply, 'Failed to add comment');
    }
  });

  fastify.get(`${base}/:id/history`, { config: READ_LIMIT }, async (request, reply) => {
    try {
      const { id } = idParamsSchema.parse(request.params);
      const { organizationId } = orgQuerySchema.parse(request.query);
      if (!(await requireMember(request, reply, organizationId))) return reply;

      const history = await incidentsService.listHistory(id, organizationId);
      if (!history) {
        return reply.status(404).send({ error: 'Incident not found' });
      }
      const seesAll = await seesPeople(organizationId, currentUser(request).id);
      return reply.send({ history: seesAll ? history : await historyForMembers(organizationId, id, history) });
    } catch (error) {
      return handleError(error, request, reply, 'Failed to get incident history');
    }
  });
}

/** `/api/v1/incidents`: session authenticated, sorted by last event by default. */
export async function incidentsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('onRequest', authenticate);
  registerIncidentRoutes(fastify, { basePath: '/api/v1/incidents', defaultSort: 'last_event_at' });
}
