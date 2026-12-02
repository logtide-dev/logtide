import { z } from 'zod';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { db } from '../../../database/connection.js';
import { MonitorService } from '../../monitoring/service.js';
import type { Monitor } from '../../monitoring/types.js';
import { statusIncidentService, type StatusIncident } from '../../status-incidents/service.js';
import { maintenanceService, type Maintenance } from '../../maintenances/service.js';
import {
  MaintenanceProjectError,
  createMaintenanceChecked,
  createMaintenanceSchema,
  updateMaintenanceChecked,
  updateMaintenanceSchema,
} from '../../maintenances/commands.js';
import { InvalidMonitorIdsError, MAX_LINKED_MONITORS } from '../../monitoring/component-links.js';
import { getProjectHealthDetail } from '../../projects/stats.js';
import { findHostInProject, listHostsByProject, toHostDetail, toHostSummary } from '../../hardware/repository.js';
import {
  McpToolError,
  assertItemReachable,
  pickProject,
  requireScope,
  requireWrite,
  type McpAccessContext,
} from '../access-context.js';
import { checkWriteRate, recordMcpWrite, requireAdmin, resolveActor } from '../write.js';
import { inProject, runTool } from '../output.js';
import {
  toMonitorView,
  viewHardwareHost,
  viewHardwareHostDetail,
  viewMaintenance,
  viewMonitorResult,
  viewOutage,
  viewProjectHealth,
  viewStatusIncident,
  viewStatusIncidentUpdate,
  viewUptime,
} from '../views/monitoring.js';
import { projectIdArg } from './logs.js';

const monitorService = new MonitorService(db);

const uuid = (name: string, from: string) =>
  z.string().uuid({ message: `${name} must be a UUID` }).describe(`${name} from ${from}.`);

/**
 * Loads a project scoped item with the organization of the picked project and
 * requires it to belong to that project. Missing, other project and other
 * organization all answer the same.
 */
async function loadInPickedProject<T extends { projectId: string; organizationId?: string }>(
  ctx: McpAccessContext,
  projectId: string | undefined,
  what: string,
  load: (organizationId: string) => Promise<T | null>,
): Promise<{ item: T; project: ReturnType<typeof pickProject> }> {
  const project = pickProject(ctx, projectId);
  const item = await load(project.organizationId);
  if (!item || item.projectId !== project.id) throw new McpToolError(`${what} not found or not accessible`);
  assertItemReachable(ctx, { organizationId: project.organizationId, projectId: item.projectId }, what);
  return { item, project };
}

/** A monitor of the picked project (see loadInPickedProject). Reused by write tools. */
export function loadReachableMonitor(ctx: McpAccessContext, id: string, projectId?: string) {
  return loadInPickedProject<Monitor>(ctx, projectId, 'Monitor', (org) => monitorService.getMonitor(id, org));
}

/** A maintenance of the picked project (see loadInPickedProject). Reused by write tools. */
export function loadReachableMaintenance(ctx: McpAccessContext, id: string, projectId?: string) {
  return loadInPickedProject<Maintenance>(ctx, projectId, 'Maintenance', (org) => maintenanceService.getById(id, org));
}

async function loadReachableStatusIncident(ctx: McpAccessContext, id: string, projectId?: string) {
  return loadInPickedProject<StatusIncident>(ctx, projectId, 'Status incident', (org) =>
    statusIncidentService.getById(id, org),
  );
}

export function registerMonitoringTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('monitoring')) return;

  server.registerTool(
    'list_monitors',
    {
      description:
        'List the uptime monitors of one project with their current status. ' +
        'Targets are shortened to scheme and host; paths, query strings, credentials and headers are never returned.',
      inputSchema: { projectId: projectIdArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_monitors', async () => {
        requireScope(ctx, 'monitoring');
        const project = pickProject(ctx, args.projectId);
        const monitors = await inProject(base, project, () =>
          monitorService.listMonitors(project.organizationId, project.id),
        );
        return { monitors: monitors.map(toMonitorView) };
      }),
  );

  server.registerTool(
    'get_monitor',
    {
      description:
        'One monitor with its status, its last 20 check results, uptime per window (24h, 7d, 30d, 90d) and recent outages. ' +
        'The monitor id is a credential for heartbeat monitors: use it only in this tool, never repeat it in messages, logs or tickets.',
      inputSchema: { monitorId: uuid('monitorId', 'list_monitors'), projectId: projectIdArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_monitor', async () => {
        requireScope(ctx, 'monitoring');
        const { item, project } = await loadReachableMonitor(ctx, args.monitorId, args.projectId);
        const [results, uptime, outages] = await inProject(base, project, () =>
          Promise.all([
            monitorService.getRecentResults(item.id, project.organizationId, 20),
            monitorService.getUptimeSummary(item.id, project.organizationId),
            monitorService.getOutages(item.id, project.organizationId, 10),
          ]),
        );
        return {
          monitor: toMonitorView(item),
          results: results.map(viewMonitorResult),
          uptime: viewUptime(uptime),
          outages: (outages?.outages ?? []).map(viewOutage),
        };
      }),
  );

  server.registerTool(
    'list_status_incidents',
    {
      description: 'List the status page incidents of one project, newest first, with status, severity and affected monitor ids.',
      inputSchema: {
        projectId: projectIdArg,
        limit: z.number().int().min(1).max(100).default(30).describe('Maximum incidents returned, 1 to 100. Default 30.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_status_incidents', async () => {
        requireScope(ctx, 'monitoring');
        const project = pickProject(ctx, args.projectId);
        const all = await inProject(base, project, () =>
          statusIncidentService.list(project.id, project.organizationId),
        );
        return { incidents: all.slice(0, args.limit).map(viewStatusIncident), total: all.length };
      }),
  );

  server.registerTool(
    'get_status_incident',
    {
      description: 'One status page incident with its timeline of updates.',
      inputSchema: { incidentId: uuid('incidentId', 'list_status_incidents'), projectId: projectIdArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_status_incident', async () => {
        requireScope(ctx, 'monitoring');
        const { item, project } = await loadReachableStatusIncident(ctx, args.incidentId, args.projectId);
        // getUpdates does no organization check: only called after the item was verified.
        const updates = await inProject(base, project, () => statusIncidentService.getUpdates(item.id));
        return { incident: viewStatusIncident(item), updates: updates.map(viewStatusIncidentUpdate) };
      }),
  );

  server.registerTool(
    'list_maintenances',
    {
      description: 'List the scheduled maintenances of one project, newest first, with window, status and affected monitor ids.',
      inputSchema: {
        projectId: projectIdArg,
        limit: z.number().int().min(1).max(100).default(30).describe('Maximum maintenances returned, 1 to 100. Default 30.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_maintenances', async () => {
        requireScope(ctx, 'monitoring');
        const project = pickProject(ctx, args.projectId);
        const all = await inProject(base, project, () => maintenanceService.list(project.id, project.organizationId));
        return { maintenances: all.slice(0, args.limit).map(viewMaintenance), total: all.length };
      }),
  );

  server.registerTool(
    'project_health',
    {
      description:
        'Ingestion health of one project: overall status, last event time, open and recently resolved health issues ' +
        '(silent project, rejected records, clock skew, revoked key use) and the 24 hour counters.',
      inputSchema: { projectId: projectIdArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('project_health', async () => {
        requireScope(ctx, 'monitoring');
        const project = pickProject(ctx, args.projectId);
        const health = await inProject(base, project, () => getProjectHealthDetail(project.organizationId, project.id));
        return viewProjectHealth(health);
      }),
  );

  server.registerTool(
    'list_hardware_hosts',
    {
      description: 'List the hardware hosts of one project (reported by the hardware agent), worst status first.',
      inputSchema: { projectId: projectIdArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_hardware_hosts', async () => {
        requireScope(ctx, 'monitoring');
        const project = pickProject(ctx, args.projectId);
        const rows = await inProject(base, project, () => listHostsByProject(project.id, project.organizationId));
        return { hosts: rows.map((r) => viewHardwareHost(toHostSummary(r))) };
      }),
  );

  server.registerTool(
    'get_hardware_host',
    {
      description: 'One hardware host with its component statuses, findings and collector states.',
      inputSchema: { hostId: uuid('hostId', 'list_hardware_hosts'), projectId: projectIdArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_hardware_host', async () => {
        requireScope(ctx, 'monitoring');
        const project = pickProject(ctx, args.projectId);
        const row = await inProject(base, project, () =>
          findHostInProject(args.hostId, project.id, project.organizationId),
        );
        if (!row) throw new McpToolError('Hardware host not found or not accessible');
        return { host: viewHardwareHostDetail(toHostDetail(row)) };
      }),
  );

  registerMonitoringWriteTools(server, ctx, base);
}

// ---------------------------------------------------------------------------
// Write tools (write scope `monitoring`). Same order as every write tool:
// requireWrite -> load and check reachability -> resolveActor -> role ->
// checkWriteRate -> command -> recordMcpWrite -> view.
// ---------------------------------------------------------------------------

const optionalProjectId = z
  .string()
  .optional()
  .describe('Project id from list_projects. Optional when the credential reaches a single project.');

const isoDate = (what: string) =>
  z.string().datetime({ offset: true }).describe(`${what} as an ISO 8601 date with offset, for example 2026-12-05T22:00:00Z.`);

const setMonitorEnabledInput = z
  .object({
    monitorId: uuid('monitorId', 'list_monitors'),
    projectId: optionalProjectId,
    enabled: z.boolean().describe('true resumes the monitor, false pauses it.'),
  })
  .strict();

const createMaintenanceInput = z
  .object({
    projectId: optionalProjectId,
    title: z.string().min(1).max(255),
    description: z.string().max(5000).optional(),
    scheduledStart: isoDate('Start of the window'),
    scheduledEnd: isoDate('End of the window, after the start'),
    autoUpdateStatus: z
      .boolean()
      .optional()
      .describe('Move the status from scheduled to in progress to completed by itself at the window times. Default true.'),
    monitorIds: z
      .array(z.string().uuid())
      .max(MAX_LINKED_MONITORS)
      .optional()
      .describe('Monitors of the same project affected by the window.'),
  })
  .strict();

const updateMaintenanceInput = z
  .object({
    maintenanceId: uuid('maintenanceId', 'list_maintenances'),
    projectId: optionalProjectId,
    title: z.string().min(1).max(255).optional(),
    description: z.string().max(5000).optional(),
    status: z.enum(['scheduled', 'in_progress', 'completed']).optional(),
    scheduledStart: isoDate('Start of the window').optional(),
    scheduledEnd: isoDate('End of the window').optional(),
    autoUpdateStatus: z.boolean().optional(),
    monitorIds: z
      .array(z.string().uuid())
      .max(MAX_LINKED_MONITORS)
      .optional()
      .describe('Replaces the affected monitors; an empty list clears them.'),
  })
  .strict();

/** Command failures the agent can act on become normal tool failures. */
async function asToolError<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof MaintenanceProjectError || err instanceof InvalidMonitorIdsError) {
      throw new McpToolError(err.message);
    }
    throw err;
  }
}

const toIso = (value: string | undefined) => (value === undefined ? undefined : new Date(value).toISOString());

function registerMonitoringWriteTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.writeScopes.has('monitoring')) return;
  const annotations = { readOnlyHint: false, destructiveHint: false };

  server.registerTool(
    'set_monitor_enabled',
    {
      description:
        'Pause (enabled false) or resume (enabled true) one monitor. Only the enabled flag changes. ' +
        'Pausing a monitor resolves its open incident and resets its failure count, so a resumed monitor starts a fresh evaluation.',
      inputSchema: setMonitorEnabledInput,
      annotations,
    },
    (args) =>
      runTool('set_monitor_enabled', async () => {
        requireWrite(ctx, 'monitoring');
        const { item, project } = await loadReachableMonitor(ctx, args.monitorId, args.projectId);
        const actor = await resolveActor(ctx, project.organizationId);
        checkWriteRate(ctx);

        const updated = await inProject(base, project, () =>
          monitorService.updateMonitor(item.id, project.organizationId, { enabled: args.enabled }),
        );
        if (!updated) throw new McpToolError('Monitor not found or not accessible');
        await recordMcpWrite(ctx, actor, {
          organizationId: project.organizationId,
          action: 'monitor.updated',
          resourceType: 'monitor',
          resourceId: item.id,
          metadata: { updatedFields: ['enabled'], enabled: args.enabled, name: updated.name },
        });
        return { monitor: toMonitorView(updated) };
      }),
  );

  server.registerTool(
    'create_maintenance',
    {
      description:
        'Schedule a maintenance window for a project. It appears on the status page and, as in the dashboard, ' +
        'emails the confirmed status page subscribers. Needs an organization owner or admin.',
      inputSchema: createMaintenanceInput,
      annotations,
    },
    (args) =>
      runTool('create_maintenance', async () => {
        requireWrite(ctx, 'monitoring');
        const project = pickProject(ctx, args.projectId);
        const parsed = createMaintenanceSchema.safeParse({
          organizationId: project.organizationId,
          projectId: project.id,
          title: args.title,
          description: args.description,
          scheduledStart: toIso(args.scheduledStart),
          scheduledEnd: toIso(args.scheduledEnd),
          autoUpdateStatus: args.autoUpdateStatus,
          monitorIds: args.monitorIds,
        });
        if (!parsed.success) throw new McpToolError(parsed.error.issues[0].message);
        const actor = await resolveActor(ctx, project.organizationId);
        requireAdmin(actor, 'Scheduling a maintenance');
        checkWriteRate(ctx); // counts attempts, including ones refused below by the command

        // created_by is nullable (migration 036): an organization token stores no creator.
        const maintenance = await asToolError(() =>
          inProject(base, project, () => createMaintenanceChecked(parsed.data, actor.userId)),
        );
        await recordMcpWrite(ctx, actor, {
          organizationId: project.organizationId,
          action: 'maintenance.created',
          resourceType: 'maintenance',
          resourceId: maintenance.id,
          metadata: { title: maintenance.title, projectId: project.id },
        });
        return { maintenance: viewMaintenance(maintenance) };
      }),
  );

  server.registerTool(
    'update_maintenance',
    {
      description:
        'Change a maintenance window: only the fields you send are changed (monitorIds replaces the affected monitors). ' +
        'Subscribers are not notified of changes. Needs an organization owner or admin.',
      inputSchema: updateMaintenanceInput,
      annotations,
    },
    (args) =>
      runTool('update_maintenance', async () => {
        requireWrite(ctx, 'monitoring');
        const { item, project } = await loadReachableMaintenance(ctx, args.maintenanceId, args.projectId);
        const { maintenanceId: _id, projectId: _project, ...fields } = args;
        const sent = {
          ...fields,
          scheduledStart: toIso(fields.scheduledStart),
          scheduledEnd: toIso(fields.scheduledEnd),
        };
        const parsed = updateMaintenanceSchema.safeParse(
          Object.fromEntries(Object.entries(sent).filter(([, v]) => v !== undefined)),
        );
        if (!parsed.success) throw new McpToolError(parsed.error.issues[0].message);
        // The window the maintenance will have after the change, not only what was named.
        const start = new Date(parsed.data.scheduledStart ?? item.scheduledStart).getTime();
        const end = new Date(parsed.data.scheduledEnd ?? item.scheduledEnd).getTime();
        if (end <= start) throw new McpToolError('End time must be after start time');
        const actor = await resolveActor(ctx, project.organizationId);
        requireAdmin(actor, 'Changing a maintenance');
        checkWriteRate(ctx); // counts attempts, including ones refused below by the command

        const maintenance = await asToolError(() =>
          inProject(base, project, () => updateMaintenanceChecked(item.id, project.organizationId, parsed.data)),
        );
        if (!maintenance) throw new McpToolError('Maintenance not found or not accessible');
        await recordMcpWrite(ctx, actor, {
          organizationId: project.organizationId,
          action: 'maintenance.updated',
          resourceType: 'maintenance',
          resourceId: item.id,
          metadata: { updatedFields: Object.keys(parsed.data) },
        });
        return { maintenance: viewMaintenance(maintenance) };
      }),
  );
}
