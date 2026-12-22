import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  INCIDENT_RECEIVER_TYPES,
  logSchema,
  receiverAdapterTypeSchema,
  receiverFieldMappingSchema,
  receiverIncidentSettingsSchema,
  type ReceiverAdapterType,
  type ReceiverFieldMapping,
  type ReceiverIncidentSettings,
} from '@logtide/shared';
import { cleanJson, inspectJson } from '@logtide/reservoir';
import { context } from '@logtide/shared/context';
import { receiversService } from './service.js';
import { getAdapter } from './adapters/index.js';
import { authenticate } from '../auth/middleware.js';
import { projectsService } from '../projects/service.js';
import { auditLogService } from '../audit-log/index.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';
import { emailVerificationService } from '../users/email-verification.js';
import { termsAcceptanceService } from '../users/terms.js';
import { OrganizationsService } from '../organizations/service.js';

const organizationsService = new OrganizationsService();
const ADMIN_ONLY_ERROR = 'Only organization owners and admins can manage receivers';

const MAX_LEVEL_MAP_ENTRIES = 100;
const LEVEL_MAP_ERROR = `levelMap can have at most ${MAX_LEVEL_MAP_ENTRIES} entries`;

/** A larger map stored before the limit existed stays usable as long as it is not changed. */
function levelMapTooBig(next: ReceiverFieldMapping | null | undefined, stored?: ReceiverFieldMapping | null): boolean {
  const map = next?.levelMap;
  return !!map && Object.keys(map).length > MAX_LEVEL_MAP_ENTRIES && !isDeepStrictEqual(map, stored?.levelMap);
}

/** Wazuh levels go from 0 to 16. */
const minLevelSchema = z.number().int().min(0).max(16).optional().nullable();

const createReceiverSchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(100, 'Name too long'),
    adapterType: receiverAdapterTypeSchema,
    fieldMapping: receiverFieldMappingSchema.optional().nullable(),
    incidentSettings: receiverIncidentSettingsSchema.optional().nullable(),
    minLevel: minLevelSchema,
  })
  .refine((v) => v.adapterType === 'generic' || v.fieldMapping == null, {
    message: 'fieldMapping is only supported by the generic adapter',
    path: ['fieldMapping'],
  })
  .refine((v) => v.adapterType === 'wazuh' || v.minLevel == null, {
    message: 'minLevel is only supported by the wazuh adapter',
    path: ['minLevel'],
  });

/** Null when the settings fit the type of the receiver, else what is wrong. */
function incidentSettingsProblem(type: ReceiverAdapterType, settings: ReceiverIncidentSettings): string | null {
  if (!(INCIDENT_RECEIVER_TYPES as readonly string[]).includes(type)) {
    return settings.output === 'logs' && !settings.mapping && !settings.notify
      ? null
      : 'This type of receiver only produces logs';
  }
  if (type !== 'generic') return settings.mapping ? 'mapping is only supported by the generic adapter' : null;
  return settings.output !== 'logs' && !settings.mapping ? 'Say which fields hold the title and the key of an incident' : null;
}

/** Grafana and Alertmanager are there to open incidents; the others keep producing logs. */
function defaultSettings(type: ReceiverAdapterType): ReceiverIncidentSettings | null {
  return type === 'grafana' || type === 'alertmanager' ? { output: 'incidents' } : null;
}

const MAX_TEST_BYTES = 256 * 1024;
const TEST_LOGS_SHOWN = 10;

const testReceiverSchema = z.object({
  name: z.string().max(100).optional(),
  adapterType: receiverAdapterTypeSchema,
  fieldMapping: receiverFieldMappingSchema.optional().nullable(),
  incidentSettings: receiverIncidentSettingsSchema.optional().nullable(),
  minLevel: minLevelSchema,
  payload: z.record(z.string(), z.unknown()),
});

const updateReceiverSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(100).optional(),
    enabled: z.boolean().optional(),
    fieldMapping: receiverFieldMappingSchema.optional().nullable(),
    incidentSettings: receiverIncidentSettingsSchema.optional().nullable(),
    minLevel: minLevelSchema,
    // What the caller was looking at: the write is refused if that is not so any more.
    expected: z
      .strictObject({
        name: z.string().optional(),
        fieldMapping: z.unknown().optional(),
        incidentSettings: z.unknown().optional(),
        minLevel: z.number().nullable().optional(),
      })
      .optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.enabled !== undefined ||
      v.fieldMapping !== undefined ||
      v.incidentSettings !== undefined ||
      v.minLevel !== undefined,
    { message: 'At least one field must be provided' }
  );

const projectIdSchema = z.object({
  projectId: z.string().guid('Invalid project ID format'),
});

const receiverIdSchema = z.object({
  projectId: z.string().guid('Invalid project ID format'),
  id: z.string().guid('Invalid receiver ID format'),
});

const testMappingSchema = z.strictObject({
  eventId: z.string().guid('Invalid event ID format'),
  fieldMapping: receiverFieldMappingSchema.nullable(),
  /** The name being edited, which is the service of a log that maps none. */
  name: z.string().trim().min(1).max(100).optional(),
});

const eventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function receiversRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  // List receivers for a project
  fastify.get('/:projectId/receivers', async (request: any, reply) => {
    try {
      const { projectId } = projectIdSchema.parse(request.params);

      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({ error: 'Project not found or access denied' });
      }

      const receivers = await receiversService.listReceivers(projectId);
      return reply.send({ receivers });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Invalid project ID format' });
      }
      throw error;
    }
  });

  // What a pasted message would do, before anything is saved. Stores nothing.
  fastify.post(
    '/:projectId/receivers/test',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request: any, reply) => {
      try {
        const { projectId } = projectIdSchema.parse(request.params);
        const body = testReceiverSchema.parse(request.body);
        const project = await projectsService.getProjectById(projectId, request.user.id);
        if (!project || project.deletedAt) {
          return reply.status(404).send({ error: 'Project not found or access denied' });
        }
        if (!(await organizationsService.isOwnerOrAdmin(project.organizationId, request.user.id))) {
          return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
        }
        const settings = body.incidentSettings ?? defaultSettings(body.adapterType);
        const problem = settings && incidentSettingsProblem(body.adapterType, settings);
        if (problem) return reply.status(400).send({ error: problem });
        if (inspectJson(body.payload) === 'too_deep') {
          return reply.status(400).send({ error: 'Payload nested too deep (max 100 levels)' });
        }
        if (Buffer.byteLength(JSON.stringify(body.payload), 'utf8') > MAX_TEST_BYTES) {
          return reply.status(413).send({ error: 'Payload too large (max 256 KB)' });
        }

        let result;
        try {
          result = getAdapter(body.adapterType)(cleanJson(body.payload), {
            id: 'test',
            name: body.name || 'Test receiver',
            adapterType: body.adapterType,
            fieldMapping: body.fieldMapping ?? null,
            incidentSettings: settings,
            minLevel: body.minLevel,
          });
        } catch (error) {
          return reply.send({
            skipped: `adapter error: ${error instanceof Error ? error.message : String(error)}`,
            logCount: 0,
            logs: [],
            incidents: [],
            detections: [],
          });
        }
        if (result.kind === 'skipped') {
          return reply.send({ skipped: result.reason, logCount: 0, logs: [], incidents: [], detections: [] });
        }
        return reply.send({
          skipped: null,
          logCount: result.logs.length,
          logs: result.logs.slice(0, TEST_LOGS_SHOWN),
          incidents: result.incidents ?? [],
          detections: result.detections ?? [],
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Validation error', details: error.issues });
        }
        throw error;
      }
    }
  );

  // Create a receiver
  fastify.post('/:projectId/receivers', async (request: any, reply) => {
    try {
      const { projectId } = projectIdSchema.parse(request.params);
      const body = createReceiverSchema.parse(request.body);
      if (levelMapTooBig(body.fieldMapping)) {
        return reply.status(400).send({ error: LEVEL_MAP_ERROR });
      }

      // A receiver mints an ingest credential, so it carries the same gates as
      // API key creation (both no-ops unless their hosting seam is on).
      if (await emailVerificationService.isBlocked(request.user.id)) {
        return reply.status(403).send({ error: 'email_not_verified' });
      }
      if (await termsAcceptanceService.isPending(request.user.id)) {
        return reply.status(403).send({ error: 'terms_not_accepted' });
      }

      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({ error: 'Project not found or access denied' });
      }
      if (!(await organizationsService.isOwnerOrAdmin(project.organizationId, request.user.id))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const incidentSettings = body.incidentSettings ?? defaultSettings(body.adapterType);
      const problem = incidentSettings && incidentSettingsProblem(body.adapterType, incidentSettings);
      if (problem) return reply.status(400).send({ error: problem });

      const result = await withLimitLock(project.organizationId, 'receivers.max', async () => {
        await context.runAsSystem('receivers:create-limit-check', async () => {
          await context.with({ organizationId: project.organizationId }, async () => {
            const count = await receiversService.countReceiversForOrg(project.organizationId);
            await assertWithinLimit('receivers.max', count);
          });
        });

        return receiversService.createReceiver({
          projectId,
          name: body.name,
          adapterType: body.adapterType,
          fieldMapping: body.fieldMapping ?? null,
          incidentSettings,
          minLevel: body.minLevel ?? null,
        });
      });

      await auditLogService.record({
        action: 'receiver.created',
        target: { type: 'receiver', id: result.id },
        organizationId: project.organizationId,
        metadata: { name: body.name, adapterType: body.adapterType, projectId },
      });

      return reply.status(201).send({
        id: result.id,
        token: result.token,
        ingestPath: `/api/v1/receivers/${result.id}/${result.token}`,
        message: 'Receiver created. Save the URL securely - the token will not be shown again.',
      });
    } catch (error) {
      if (error instanceof CapabilityError) {
        throw error;
      }
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Validation error', details: error.issues });
      }
      throw error;
    }
  });

  // Update a receiver (rename, enable/disable, edit field mapping)
  fastify.patch('/:projectId/receivers/:id', async (request: any, reply) => {
    try {
      const { projectId, id } = receiverIdSchema.parse(request.params);
      const { expected, ...body } = updateReceiverSchema.parse(request.body);

      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({ error: 'Project not found or access denied' });
      }
      if (!(await organizationsService.isOwnerOrAdmin(project.organizationId, request.user.id))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const receiver = await receiversService.getReceiver(id, projectId);
      if (!receiver) {
        return reply.status(404).send({ error: 'Receiver not found' });
      }
      if (body.fieldMapping != null && receiver.adapterType !== 'generic') {
        return reply.status(400).send({ error: 'fieldMapping is only supported by the generic adapter' });
      }

      if (levelMapTooBig(body.fieldMapping, receiver.fieldMapping)) {
        return reply.status(400).send({ error: LEVEL_MAP_ERROR });
      }

      if (body.minLevel != null && receiver.adapterType !== 'wazuh') {
        return reply.status(400).send({ error: 'minLevel is only supported by the wazuh adapter' });
      }
      const problem = body.incidentSettings && incidentSettingsProblem(receiver.adapterType, body.incidentSettings);
      if (problem) return reply.status(400).send({ error: problem });

      const result = await receiversService.editReceiver(id, projectId, body, expected);
      if (result.status === 'not_found') {
        return reply.status(404).send({ error: 'Receiver not found' });
      }
      if (result.status === 'changed') {
        const { name, fieldMapping } = result.current;
        return reply.status(409).send({
          error:
            'This receiver was changed since you opened it, so nothing was saved. ' +
            `Name now: "${name}". Field mapping now: ${fieldMapping ? JSON.stringify(fieldMapping).slice(0, 500) : 'none'}. ` +
            'Close this dialog and open it again to edit the current values.',
          current: result.current,
        });
      }
      await auditLogService.record({
        action: 'receiver.updated',
        target: { type: 'receiver', id },
        organizationId: project.organizationId,
        metadata: { projectId, ...body },
      });
      return reply.send({ success: true });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Validation error', details: error.issues });
      }
      throw error;
    }
  });

  // Delete a receiver
  fastify.delete('/:projectId/receivers/:id', async (request: any, reply) => {
    try {
      const { projectId, id } = receiverIdSchema.parse(request.params);

      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({ error: 'Project not found or access denied' });
      }
      if (!(await organizationsService.isOwnerOrAdmin(project.organizationId, request.user.id))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const deleted = await receiversService.deleteReceiver(id, projectId);
      if (!deleted) {
        return reply.status(404).send({ error: 'Receiver not found' });
      }

      await auditLogService.record({
        action: 'receiver.deleted',
        target: { type: 'receiver', id },
        organizationId: project.organizationId,
        metadata: { projectId },
      });

      return reply.status(204).send();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Invalid ID format' });
      }
      throw error;
    }
  });

  // What a past event would become with a field mapping. Reads only: nothing is
  // stored or ingested, and the masking and pipelines of ingestion do not run.
  fastify.post('/:projectId/receivers/:id/test-mapping', async (request: any, reply) => {
    try {
      const { projectId, id } = receiverIdSchema.parse(request.params);
      const body = testMappingSchema.parse(request.body);

      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({ error: 'Project not found or access denied' });
      }
      if (!(await organizationsService.isOwnerOrAdmin(project.organizationId, request.user.id))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const receiver = await receiversService.getReceiver(id, projectId);
      if (!receiver) {
        return reply.status(404).send({ error: 'Receiver not found' });
      }
      if (receiver.adapterType !== 'generic') {
        return reply.status(400).send({ error: 'fieldMapping is only supported by the generic adapter' });
      }
      if (levelMapTooBig(body.fieldMapping, receiver.fieldMapping)) {
        return reply.status(400).send({ error: LEVEL_MAP_ERROR });
      }
      const event = await receiversService.getEventPayload(id, body.eventId);
      if (!event) {
        return reply.status(404).send({ error: 'Event not found' });
      }

      const result = getAdapter('generic')(event.rawPayload, {
        id,
        name: body.name ?? receiver.name,
        adapterType: 'generic',
        fieldMapping: body.fieldMapping,
        receivedAt: event.receivedAt,
      });
      if (result.kind === 'skipped') {
        return reply.send({ log: null, error: result.reason });
      }
      const parsed = logSchema.safeParse(result.logs[0]);
      return reply.send(
        parsed.success
          ? { log: parsed.data, error: null }
          : { log: null, error: parsed.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ') },
      );
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Validation error', details: error.issues });
      }
      throw error;
    }
  });

  // Recent events for a receiver (debug view)
  fastify.get('/:projectId/receivers/:id/events', async (request: any, reply) => {
    try {
      const { projectId, id } = receiverIdSchema.parse(request.params);
      const { limit } = eventsQuerySchema.parse(request.query ?? {});

      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({ error: 'Project not found or access denied' });
      }

      // Confirm the receiver belongs to this project before listing its events.
      const receivers = await receiversService.listReceivers(projectId);
      if (!receivers.some((r) => r.id === id)) {
        return reply.status(404).send({ error: 'Receiver not found' });
      }

      const events = await receiversService.listEvents(id, limit);
      return reply.send({ events });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Invalid ID format' });
      }
      throw error;
    }
  });
}
