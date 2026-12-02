import { z } from 'zod';
import { maintenanceService, type Maintenance, type UpdateMaintenanceInput } from './service.js';
import { projectsService } from '../projects/service.js';
import { MAX_LINKED_MONITORS } from '../monitoring/component-links.js';
import { enqueueStatusSubscriberNotification } from '../../queue/jobs/monitor-status-subscribers.js';

// Shared by the REST routes and the MCP write tools. Callers authorize the
// organization (membership, admin role or token reach) first.

export const createMaintenanceSchema = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid(),
  title: z.string().min(1).max(255),
  description: z.string().max(5000).optional(),
  scheduledStart: z.string().datetime(),
  scheduledEnd: z.string().datetime(),
  autoUpdateStatus: z.boolean().optional(),
  monitorIds: z.array(z.string().guid()).max(MAX_LINKED_MONITORS).optional(),
}).refine((d) => new Date(d.scheduledEnd) > new Date(d.scheduledStart), {
  message: 'End time must be after start time',
});

export const updateMaintenanceSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  description: z.string().max(5000).optional(),
  status: z.enum(['scheduled', 'in_progress', 'completed']).optional(),
  scheduledStart: z.string().datetime().optional(),
  scheduledEnd: z.string().datetime().optional(),
  autoUpdateStatus: z.boolean().optional(),
  monitorIds: z.array(z.string().guid()).max(MAX_LINKED_MONITORS).optional(),
});

export type CreateMaintenanceCommandInput = z.infer<typeof createMaintenanceSchema>;
export type UpdateMaintenanceCommandInput = z.infer<typeof updateMaintenanceSchema>;

/** The project is not a project of the organization (REST 400). */
export class MaintenanceProjectError extends Error {
  constructor() {
    super('projectId does not belong to the organization');
    this.name = 'MaintenanceProjectError';
  }
}

/**
 * Project check, insert (monitor ids must belong to the project, else
 * InvalidMonitorIdsError) and the subscriber notification, best effort.
 * `input` is already parsed with createMaintenanceSchema.
 */
export async function createMaintenanceChecked(
  input: CreateMaintenanceCommandInput,
  createdBy: string | null,
): Promise<Maintenance> {
  // The projectId is attacker-controlled in the body; ensure it belongs to the
  // caller's organization, otherwise a maintenance with a victim project_id
  // could be injected onto another tenant's public status page.
  if (!(await projectsService.projectBelongsToOrg(input.projectId, input.organizationId))) {
    throw new MaintenanceProjectError();
  }

  const maintenance = await maintenanceService.create({
    organizationId: input.organizationId,
    projectId: input.projectId,
    title: input.title,
    description: input.description,
    scheduledStart: new Date(input.scheduledStart),
    scheduledEnd: new Date(input.scheduledEnd),
    autoUpdateStatus: input.autoUpdateStatus,
    monitorIds: input.monitorIds,
    createdBy,
  });
  // Best effort: a failing queue must not fail the request.
  await enqueueStatusSubscriberNotification({
    kind: 'maintenance_scheduled',
    organizationId: maintenance.organizationId,
    projectId: maintenance.projectId,
    title: maintenance.title,
    message: maintenance.description ?? undefined,
    scheduledStart: maintenance.scheduledStart.toISOString(),
    scheduledEnd: maintenance.scheduledEnd.toISOString(),
  });
  return maintenance;
}

/** `patch` is already parsed with updateMaintenanceSchema. Null when the maintenance does not exist. */
export async function updateMaintenanceChecked(
  id: string,
  organizationId: string,
  patch: UpdateMaintenanceCommandInput,
): Promise<Maintenance | null> {
  const input: UpdateMaintenanceInput = {};
  if (patch.title !== undefined) input.title = patch.title;
  if (patch.description !== undefined) input.description = patch.description;
  if (patch.status !== undefined) input.status = patch.status;
  if (patch.scheduledStart !== undefined) input.scheduledStart = new Date(patch.scheduledStart);
  if (patch.scheduledEnd !== undefined) input.scheduledEnd = new Date(patch.scheduledEnd);
  if (patch.autoUpdateStatus !== undefined) input.autoUpdateStatus = patch.autoUpdateStatus;
  if (patch.monitorIds !== undefined) input.monitorIds = patch.monitorIds;
  return maintenanceService.update(id, organizationId, input);
}
