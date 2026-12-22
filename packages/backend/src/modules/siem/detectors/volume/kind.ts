/** Log volume detectors: what is particular to them in the detectors API. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../../../../database/connection.js';
import { DetectorError, type DetectorKind, type DetectorRouteTools } from '../types.js';
import { serviceKey, volumeConfigSchema, type VolumeConfig } from './config.js';
import { listServices, previewServices, PREVIEW_SERVICES } from './preview.js';
import { volumeStatus, volumeSummaries } from './status.js';

const orgSchema = z.object({ organizationId: z.string().guid() });
const listSchema = orgSchema.extend({ projectId: z.string().guid().optional() });
const idSchema = z.object({ id: z.string().guid() });

const READ = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

function routes(fastify: FastifyInstance, tools: DetectorRouteTools): void {
  const base = '/api/v1/siem/detectors';

  fastify.get(`${base}/log-volume/services`, READ, async (request, reply) => {
    const { organizationId, projectId } = listSchema.parse(request.query);
    if (!(await tools.allow(request, reply, organizationId))) return reply;
    return reply.send({
      services: await listServices(organizationId, projectId),
      previewBatch: PREVIEW_SERVICES,
    });
  });

  fastify.get(`${base}/:id/services`, READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await tools.allow(request, reply, organizationId))) return reply;
    return tools.answer(reply, async () => reply.send(await volumeStatus(organizationId, id)));
  });
}

export const volumeKind: DetectorKind = {
  type: 'log_volume',
  defaults: { severity: 'medium', opensIncident: false },
  canOpenIncidents: false,
  takesEmailRecipients: false,

  async parseConfig(config, { organizationId }) {
    const parsed = volumeConfigSchema.parse(config);
    const services = [...new Map(parsed.services.map((s) => [serviceKey(s), s])).values()];
    const ids = [...new Set(services.map((s) => s.projectId))];
    const found = await db
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .where('id', 'in', ids)
      .execute();
    if (found.length !== ids.length) throw new DetectorError('Project not found', 404);
    return { ...parsed, services };
  },

  async preview({ organizationId }, config) {
    const parsed = config as unknown as VolumeConfig;
    return {
      services: await previewServices(organizationId, parsed),
      /** Services of the configuration left out: ask for them in another call. */
      remaining: Math.max(0, parsed.services.length - PREVIEW_SERVICES),
    };
  },

  /** Switched on again, it starts from now: what happened meanwhile is not told. */
  async onActivate(detector, organizationId) {
    await db
      .deleteFrom('service_volume_states')
      .where('organization_id', '=', organizationId)
      .where('detector_id', '=', detector.id)
      .execute();
    await db
      .updateTable('detectors')
      .set({ runtime: null })
      .where('organization_id', '=', organizationId)
      .where('id', '=', detector.id)
      .execute();
  },

  summarize: volumeSummaries,
  routes,
};
