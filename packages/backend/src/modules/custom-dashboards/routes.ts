import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { customDashboardsService } from './service.js';
import { DashboardLimitError, MAX_DASHBOARD_YAML_BYTES, PANELS_CEILING } from './limits.js';
import { applyProjectVariable, dashboardVariablesSchema, selectedProject } from './variables.js';
import { fetchPanelData, applyTimeRangeOverride } from './panel-data-service.js';
import { viewerZoneSchema } from '../../utils/time-zone-param.js';
import { PANEL_TIME_RANGES, type PanelInstance } from '@logtide/shared';
import { createWithinLimit } from './create-limit.js';
import { settlePanels } from './panel-slots.js';
import { CapabilityError } from '../../capabilities/errors.js';
import { auditLogService } from '../audit-log/service.js';
import { listDashboardTemplates } from './templates.js';
import { listPickerOptions, projectBelongsToOrg } from './options-service.js';
import { DASHBOARD_BODY_BYTES } from '../../utils/input-limits.js';

const organizationsService = new OrganizationsService();

// Each panel is validated by the service, after its size limits.
const panelsSchema = z.array(z.unknown()).max(PANELS_CEILING);

const createSchema = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid().optional().nullable(),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional().nullable(),
  isPersonal: z.boolean().optional(),
  panels: panelsSchema.optional(),
  variables: dashboardVariablesSchema.optional(),
});

const updateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional().nullable(),
  isPersonal: z.boolean().optional(),
  panels: panelsSchema.optional(),
  variables: dashboardVariablesSchema.optional(),
});

const importYamlSchema = z.object({
  organizationId: z.string().guid(),
  yaml: z.string().min(1).max(MAX_DASHBOARD_YAML_BYTES),
});

const duplicateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
});

const fromTemplateSchema = z.object({
  organizationId: z.string().guid(),
  templateId: z.string().min(1).max(64),
  projectId: z.string().guid().optional().nullable(),
  name: z.string().min(1).max(200).optional(),
});

const addPanelSchema = z.object({
  // Validated against panelConfigSchema in the service so a bad config is a
  // ZodError with field-level details.
  config: z.unknown(),
  layout: z
    .object({
      w: z.number().int().min(1).max(12).optional(),
      h: z.number().int().min(1).max(20).optional(),
    })
    .optional(),
});

const optionsQuerySchema = z.object({
  organizationId: z.string().guid(),
  kind: z.enum(['metric-names', 'services']),
  source: z.enum(['logs', 'traces', 'metrics']).optional(),
  projectId: z.string().guid().optional(),
});

const panelDataBatchSchema = z.object({
  organizationId: z.string().guid(),
  panelIds: z.array(z.string().max(64)).max(PANELS_CEILING).optional(),
  // Dashboard-level time override (#305): applied to every window-scoped
  // panel for this request only, never persisted.
  timeRange: z.enum(PANEL_TIME_RANGES).optional(),
  // Dashboard variable values by name; null = All.
  variables: z
    .record(z.string().max(32), z.string().max(500).nullable())
    .refine((v) => Object.keys(v).length <= 50, 'At most 50 variables')
    .optional(),
  // The viewer's zone, for the daily series.
  timezone: viewerZoneSchema.optional(),
});

async function checkMembership(userId: string, orgId: string): Promise<boolean> {
  const orgs = await organizationsService.getUserOrganizations(userId);
  return orgs.some((o) => o.id === orgId);
}

export { createWithinLimit };

export async function customDashboardsRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  // ─── List dashboards ────────────────────────────────────────────────────
  fastify.get('/', async (request: any, reply) => {
    const { organizationId, projectId } = request.query as {
      organizationId?: string;
      projectId?: string;
    };
    if (!organizationId) {
      return reply.status(400).send({ error: 'organizationId required' });
    }
    if (!(await checkMembership(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    const dashboards = await customDashboardsService.list(
      organizationId,
      request.user.id,
      projectId !== undefined ? projectId || null : undefined
    );
    return reply.send({ dashboards });
  });

  // ─── Get-or-create default ──────────────────────────────────────────────
  fastify.get('/default', async (request: any, reply) => {
    const { organizationId } = request.query as { organizationId?: string };
    if (!organizationId) {
      return reply.status(400).send({ error: 'organizationId required' });
    }
    if (!(await checkMembership(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    const dashboard = await customDashboardsService.ensureDefaultExists(
      organizationId,
      request.user.id
    );
    return reply.send({ dashboard });
  });

  // ─── Create ─────────────────────────────────────────────────────────────
  fastify.post('/', { bodyLimit: DASHBOARD_BODY_BYTES }, async (request: any, reply) => {
    try {
      const body = createSchema.parse(request.body);
      if (!(await checkMembership(request.user.id, body.organizationId))) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const dashboard = await createWithinLimit(body.organizationId, () =>
        customDashboardsService.create(
          {
            organizationId: body.organizationId,
            projectId: body.projectId ?? null,
            name: body.name,
            description: body.description ?? null,
            isPersonal: body.isPersonal,
            panels: body.panels as PanelInstance[] | undefined,
            variables: body.variables,
          },
          request.user.id
        )
      );

      await auditLogService.record({
        action: 'dashboard.created',
        target: { type: 'custom_dashboard', id: dashboard.id },
        organizationId: body.organizationId,
        metadata: { name: dashboard.name },
      });

      return reply.status(201).send({ dashboard });
    } catch (e) {
      if (e instanceof CapabilityError) {
        throw e;
      }
      if (e instanceof DashboardLimitError) {
        return reply.status(400).send({ error: e.message });
      }
      if (e instanceof z.ZodError) {
        return reply
          .status(400)
          .send({ error: 'Validation error', details: e.issues });
      }
      if (e instanceof Error && e.message === 'Project does not belong to the organization') {
        return reply.status(400).send({ error: e.message });
      }
      throw e;
    }
  });

  // ─── YAML import (must come before /:id routes) ─────────────────────────
  fastify.post('/import-yaml', { bodyLimit: DASHBOARD_BODY_BYTES }, async (request: any, reply) => {
    try {
      const body = importYamlSchema.parse(request.body);
      if (!(await checkMembership(request.user.id, body.organizationId))) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const dashboard = await createWithinLimit(body.organizationId, () =>
        customDashboardsService.importYaml(body.yaml, body.organizationId, request.user.id)
      );

      await auditLogService.record({
        action: 'dashboard.imported',
        target: { type: 'custom_dashboard', id: dashboard.id },
        organizationId: body.organizationId,
        metadata: { name: dashboard.name },
      });

      return reply.status(201).send({ dashboard });
    } catch (e) {
      if (e instanceof CapabilityError) {
        throw e;
      }
      if (e instanceof DashboardLimitError) {
        return reply.status(400).send({ error: e.message });
      }
      if (e instanceof z.ZodError) {
        return reply
          .status(400)
          .send({ error: 'Validation error', details: e.issues });
      }
      if (e instanceof Error) {
        return reply.status(400).send({ error: e.message });
      }
      throw e;
    }
  });

  // ─── Duplicate ──────────────────────────────────────────────────────────
  fastify.post('/:id/duplicate', async (request: any, reply) => {
    try {
      const { organizationId } = request.query as { organizationId?: string };
      if (!organizationId) {
        return reply.status(400).send({ error: 'organizationId required' });
      }
      if (!(await checkMembership(request.user.id, organizationId))) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      const body = duplicateSchema.parse(request.body ?? {});
      const sourceId = (request.params as { id: string }).id;

      const dashboard = await createWithinLimit(organizationId, () =>
        customDashboardsService.duplicate(sourceId, organizationId, request.user.id, {
          name: body.name,
        })
      );

      await auditLogService.record({
        action: 'dashboard.created',
        target: { type: 'custom_dashboard', id: dashboard.id },
        organizationId,
        metadata: { name: dashboard.name, duplicatedFrom: sourceId },
      });

      return reply.status(201).send({ dashboard });
    } catch (e) {
      if (e instanceof CapabilityError) {
        throw e;
      }
      if (e instanceof DashboardLimitError) {
        return reply.status(400).send({ error: e.message });
      }
      if (e instanceof z.ZodError) {
        return reply
          .status(400)
          .send({ error: 'Validation error', details: e.issues });
      }
      if (e instanceof Error && e.message === 'Dashboard not found') {
        return reply.status(404).send({ error: e.message });
      }
      if (e instanceof Error && e.message === 'Project does not belong to the organization') {
        return reply.status(400).send({ error: e.message });
      }
      throw e;
    }
  });

  // ─── Starter templates (must come before /:id routes) ───────────────────
  fastify.get('/templates', async (_request, reply) => {
    return reply.send({ templates: listDashboardTemplates() });
  });

  fastify.post('/from-template', async (request: any, reply) => {
    try {
      const body = fromTemplateSchema.parse(request.body);
      if (!(await checkMembership(request.user.id, body.organizationId))) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const dashboard = await createWithinLimit(body.organizationId, () =>
        customDashboardsService.createFromTemplate(
          body.templateId,
          body.organizationId,
          request.user.id,
          { projectId: body.projectId ?? null, name: body.name }
        )
      );

      await auditLogService.record({
        action: 'dashboard.imported',
        target: { type: 'custom_dashboard', id: dashboard.id },
        organizationId: body.organizationId,
        metadata: { name: dashboard.name, templateId: body.templateId },
      });

      return reply.status(201).send({ dashboard });
    } catch (e) {
      if (e instanceof CapabilityError) {
        throw e;
      }
      if (e instanceof DashboardLimitError) {
        return reply.status(400).send({ error: e.message });
      }
      if (e instanceof z.ZodError) {
        return reply
          .status(400)
          .send({ error: 'Validation error', details: e.issues });
      }
      if (e instanceof Error && e.message === 'Template not found') {
        return reply.status(404).send({ error: e.message });
      }
      if (e instanceof Error && e.message === 'Project does not belong to the organization') {
        return reply.status(400).send({ error: e.message });
      }
      throw e;
    }
  });

  // ─── Picker options (must come before /:id routes) ──────────────────────
  fastify.get('/options', async (request: any, reply) => {
    const parsed = optionsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: 'Validation error', details: parsed.error.issues });
    }
    const q = parsed.data;
    if (!(await checkMembership(request.user.id, q.organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    if (q.projectId && !(await projectBelongsToOrg(q.projectId, q.organizationId))) {
      return reply.status(400).send({ error: 'Project does not belong to the organization' });
    }

    const options = await listPickerOptions({
      organizationId: q.organizationId,
      projectId: q.projectId ?? null,
      kind: q.kind,
      source: q.source,
    });
    return reply.send({ options });
  });

  // ─── Get by ID ──────────────────────────────────────────────────────────
  fastify.get('/:id', async (request: any, reply) => {
    const { organizationId } = request.query as { organizationId?: string };
    if (!organizationId) {
      return reply.status(400).send({ error: 'organizationId required' });
    }
    if (!(await checkMembership(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    const dashboard = await customDashboardsService.getById(
      (request.params as { id: string }).id,
      organizationId,
      request.user.id
    );
    if (!dashboard) {
      return reply.status(404).send({ error: 'Not found' });
    }
    return reply.send({ dashboard });
  });

  // ─── Update ─────────────────────────────────────────────────────────────
  fastify.put('/:id', { bodyLimit: DASHBOARD_BODY_BYTES }, async (request: any, reply) => {
    try {
      const { organizationId } = request.query as { organizationId?: string };
      if (!organizationId) {
        return reply.status(400).send({ error: 'organizationId required' });
      }
      if (!(await checkMembership(request.user.id, organizationId))) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      const body = updateSchema.parse(request.body);
      const dashboard = await customDashboardsService.update(
        (request.params as { id: string }).id,
        organizationId,
        request.user.id,
        { ...body, panels: body.panels as PanelInstance[] | undefined }
      );

      await auditLogService.record({
        action: 'dashboard.updated',
        target: { type: 'custom_dashboard', id: dashboard.id },
        organizationId,
        metadata: { name: dashboard.name },
      });

      return reply.send({ dashboard });
    } catch (e) {
      if (e instanceof DashboardLimitError) {
        return reply.status(400).send({ error: e.message });
      }
      if (e instanceof z.ZodError) {
        return reply
          .status(400)
          .send({ error: 'Validation error', details: e.issues });
      }
      if (e instanceof Error && e.message === 'Dashboard not found') {
        return reply.status(404).send({ error: e.message });
      }
      if (e instanceof Error && e.message === 'Project does not belong to the organization') {
        return reply.status(400).send({ error: e.message });
      }
      throw e;
    }
  });

  // ─── Append a panel ─────────────────────────────────────────────────────
  fastify.post('/:id/panels', async (request: any, reply) => {
    try {
      const { organizationId } = request.query as { organizationId?: string };
      if (!organizationId) {
        return reply.status(400).send({ error: 'organizationId required' });
      }
      if (!(await checkMembership(request.user.id, organizationId))) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      const body = addPanelSchema.parse(request.body);

      const { dashboard, panel } = await customDashboardsService.addPanel(
        (request.params as { id: string }).id,
        organizationId,
        request.user.id,
        { config: body.config, layout: body.layout }
      );

      await auditLogService.record({
        action: 'dashboard.updated',
        target: { type: 'custom_dashboard', id: dashboard.id },
        organizationId,
        metadata: { name: dashboard.name, addedPanelType: panel.config.type },
      });

      return reply.status(201).send({ dashboard, panel });
    } catch (e) {
      if (e instanceof DashboardLimitError) {
        return reply.status(400).send({ error: e.message });
      }
      if (e instanceof z.ZodError) {
        return reply
          .status(400)
          .send({ error: 'Validation error', details: e.issues });
      }
      if (e instanceof Error && e.message === 'Dashboard not found') {
        return reply.status(404).send({ error: e.message });
      }
      if (e instanceof Error && e.message === 'Project does not belong to the organization') {
        return reply.status(400).send({ error: e.message });
      }
      throw e;
    }
  });

  // ─── Set as default ─────────────────────────────────────────────────────
  fastify.post('/:id/set-default', async (request: any, reply) => {
    const { organizationId } = request.query as { organizationId?: string };
    if (!organizationId) {
      return reply.status(400).send({ error: 'organizationId required' });
    }
    if (!(await checkMembership(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    try {
      const dashboard = await customDashboardsService.setAsDefault(
        (request.params as { id: string }).id,
        organizationId
      );

      await auditLogService.record({
        action: 'dashboard.updated',
        target: { type: 'custom_dashboard', id: dashboard.id },
        organizationId,
        metadata: { name: dashboard.name, setDefault: true },
      });

      return reply.send({ dashboard });
    } catch (e) {
      if (e instanceof Error) {
        if (e.message === 'Dashboard not found') {
          return reply.status(404).send({ error: e.message });
        }
        if (e.message.includes('cannot be set as default')) {
          return reply.status(400).send({ error: e.message });
        }
      }
      throw e;
    }
  });

  // ─── Delete ─────────────────────────────────────────────────────────────
  fastify.delete('/:id', async (request: any, reply) => {
    const { organizationId } = request.query as { organizationId?: string };
    if (!organizationId) {
      return reply.status(400).send({ error: 'organizationId required' });
    }
    if (!(await checkMembership(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    try {
      const dashboardId = (request.params as { id: string }).id;
      await customDashboardsService.delete(dashboardId, organizationId, request.user.id);

      await auditLogService.record({
        action: 'dashboard.deleted',
        target: { type: 'custom_dashboard', id: dashboardId },
        organizationId,
      });

      return reply.status(204).send();
    } catch (e) {
      if (e instanceof Error) {
        if (e.message === 'Dashboard not found') {
          return reply.status(404).send({ error: e.message });
        }
        if (e.message.includes('default')) {
          return reply.status(400).send({ error: e.message });
        }
      }
      throw e;
    }
  });

  // ─── YAML export ────────────────────────────────────────────────────────
  fastify.get('/:id/export-yaml', async (request: any, reply) => {
    const { organizationId } = request.query as { organizationId?: string };
    if (!organizationId) {
      return reply.status(400).send({ error: 'organizationId required' });
    }
    if (!(await checkMembership(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    try {
      const yamlText = await customDashboardsService.exportYaml(
        (request.params as { id: string }).id,
        organizationId,
        request.user.id
      );
      return reply
        .header('Content-Type', 'application/x-yaml')
        .header(
          'Content-Disposition',
          `attachment; filename="dashboard-${(request.params as { id: string }).id}.yaml"`
        )
        .send(yamlText);
    } catch (e) {
      if (e instanceof Error && e.message === 'Dashboard not found') {
        return reply.status(404).send({ error: e.message });
      }
      throw e;
    }
  });

  // ─── Batch panel data ───────────────────────────────────────────────────
  // POST so the (potentially long) panelIds list isn't in a query string.
  fastify.post('/:id/panels/data', async (request: any, reply) => {
    try {
      const body = panelDataBatchSchema.parse(request.body);
      if (!(await checkMembership(request.user.id, body.organizationId))) {
        return reply.status(403).send({ error: 'Forbidden' });
      }

      const dashboard = await customDashboardsService.getById(
        (request.params as { id: string }).id,
        body.organizationId,
        request.user.id
      );
      if (!dashboard) {
        return reply.status(404).send({ error: 'Dashboard not found' });
      }

      const requestedIds = body.panelIds && body.panelIds.length > 0
        ? new Set(body.panelIds)
        : null;
      const panelsToFetch = requestedIds
        ? dashboard.panels.filter((p) => requestedIds.has(p.id))
        : dashboard.panels;

      // Only declared variables reach the fetchers.
      const declared = new Set(dashboard.variables.map((v) => v.name));
      const variables: Record<string, string | null> = {};
      for (const [name, value] of Object.entries(body.variables ?? {})) {
        if (declared.has(name)) variables[name] = value;
      }

      const ctx = {
        organizationId: body.organizationId,
        userId: request.user.id,
        variables,
        timeZone: body.timezone,
      };
      const project = selectedProject(dashboard.variables, variables);
      const settled = await settlePanels(body.organizationId, panelsToFetch, (panel) =>
        fetchPanelData(
          applyProjectVariable(
            body.timeRange ? applyTimeRangeOverride(panel.config, body.timeRange) : panel.config,
            project,
          ),
          ctx
        ).then((data) => ({
          id: panel.id,
          data,
        }))
      );

      const results: Record<string, { data: unknown; error?: string }> = {};
      panelsToFetch.forEach((panel, idx) => {
        const r = settled[idx];
        if (r.status === 'fulfilled') {
          results[panel.id] = { data: r.value.data };
        } else {
          results[panel.id] = {
            data: null,
            error:
              r.reason instanceof Error
                ? r.reason.message
                : 'Failed to load panel data',
          };
        }
      });

      return reply.send({ panels: results });
    } catch (e) {
      if (e instanceof DashboardLimitError) {
        return reply.status(400).send({ error: e.message });
      }
      if (e instanceof z.ZodError) {
        return reply
          .status(400)
          .send({ error: 'Validation error', details: e.issues });
      }
      throw e;
    }
  });
}
