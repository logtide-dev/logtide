import type { FastifyInstance } from 'fastify';
import { maintenanceService } from './service.js';
import { authenticate } from '../auth/middleware.js';
import { resolveOrgProjectFilter } from '../auth/org-project-scope.js';
import { db } from '../../database/connection.js';
import { InvalidMonitorIdsError } from '../monitoring/component-links.js';
import {
  MaintenanceProjectError,
  createMaintenanceChecked,
  createMaintenanceSchema,
  updateMaintenanceChecked,
  updateMaintenanceSchema,
} from './commands.js';

async function checkOrgAdmin(userId: string, organizationId: string): Promise<boolean> {
  const member = await db
    .selectFrom('organization_members')
    .select(['id', 'role'])
    .where('user_id', '=', userId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  return member?.role === 'owner' || member?.role === 'admin';
}

async function checkOrgMember(userId: string, organizationId: string): Promise<boolean> {
  const member = await db
    .selectFrom('organization_members')
    .select('id')
    .where('user_id', '=', userId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  return !!member;
}

export async function maintenanceRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  // List maintenances of some projects, or of the whole organization without projectId
  fastify.get('/', async (request: any, reply) => {
    const { organizationId, projectId } = request.query;
    if (!organizationId) {
      return reply.status(400).send({ error: 'organizationId required' });
    }
    if (!(await checkOrgMember(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    const projectIds = await resolveOrgProjectFilter(request, reply, organizationId, projectId);
    if (projectIds === null) return;

    const maintenances = await maintenanceService.list(projectIds, organizationId);
    return reply.send({ maintenances });
  });

  // Get single maintenance
  fastify.get('/:id', async (request: any, reply) => {
    const { organizationId } = request.query;
    if (!organizationId) return reply.status(400).send({ error: 'organizationId required' });
    if (!(await checkOrgMember(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Forbidden' });
    }

    const maintenance = await maintenanceService.getById(request.params.id, organizationId);
    if (!maintenance) return reply.status(404).send({ error: 'Not found' });
    return reply.send({ maintenance });
  });

  // Create maintenance (admin/owner only)
  fastify.post('/', async (request: any, reply) => {
    const parse = createMaintenanceSchema.safeParse(request.body);
    if (!parse.success) return reply.status(400).send({ error: parse.error.issues[0].message });

    if (!(await checkOrgAdmin(request.user.id, parse.data.organizationId))) {
      return reply.status(403).send({ error: 'Admin or owner role required' });
    }

    try {
      const maintenance = await createMaintenanceChecked(parse.data, request.user.id);
      return reply.status(201).send({ maintenance });
    } catch (err) {
      if (err instanceof MaintenanceProjectError) return reply.status(400).send({ error: err.message });
      if (err instanceof InvalidMonitorIdsError) return reply.status(400).send({ error: err.message });
      throw err;
    }
  });

  // Update maintenance (admin/owner only)
  fastify.put('/:id', async (request: any, reply) => {
    const { organizationId } = request.query;
    if (!organizationId) return reply.status(400).send({ error: 'organizationId required' });
    if (!(await checkOrgAdmin(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Admin or owner role required' });
    }

    const parse = updateMaintenanceSchema.safeParse(request.body);
    if (!parse.success) return reply.status(400).send({ error: parse.error.issues[0].message });

    try {
      const maintenance = await updateMaintenanceChecked(request.params.id, organizationId, parse.data);
      if (!maintenance) return reply.status(404).send({ error: 'Not found' });
      return reply.send({ maintenance });
    } catch (err) {
      if (err instanceof InvalidMonitorIdsError) return reply.status(400).send({ error: err.message });
      throw err;
    }
  });

  // Delete maintenance (admin/owner only)
  fastify.delete('/:id', async (request: any, reply) => {
    const { organizationId } = request.query;
    if (!organizationId) return reply.status(400).send({ error: 'organizationId required' });
    if (!(await checkOrgAdmin(request.user.id, organizationId))) {
      return reply.status(403).send({ error: 'Admin or owner role required' });
    }

    const deleted = await maintenanceService.delete(request.params.id, organizationId);
    if (!deleted) return reply.status(404).send({ error: 'Not found' });
    return reply.status(204).send();
  });
}
