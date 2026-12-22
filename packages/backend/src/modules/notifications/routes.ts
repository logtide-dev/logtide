import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { notificationsService, NOTIFICATION_TYPES } from './service.js';
import { authenticate } from '../auth/middleware.js';

const notificationIdSchema = z.object({
  id: z.string().guid('Invalid notification ID format'),
});

const parsePositiveInt = (val: string | undefined, fallback: number, max: number): number => {
  if (!val) return fallback;
  const n = parseInt(val, 10);
  if (isNaN(n) || n < 0) return fallback;
  return Math.min(n, max);
};

const filterSchema = z.object({
  organizationId: z.string().guid().optional(),
  type: z.enum(NOTIFICATION_TYPES).optional(),
});

// Strict: a misspelled filter must not turn into "delete everything".
const deleteQuerySchema = filterSchema
  .extend({ before: z.string().datetime({ offset: true }).optional() })
  .strict();

const getNotificationsQuerySchema = filterSchema.extend({
  unreadOnly: z
    .string()
    .optional()
    .transform((val) => val === 'true'),
  limit: z
    .string()
    .optional()
    .transform((val) => parsePositiveInt(val, 50, 200)),
  offset: z
    .string()
    .optional()
    .transform((val) => parsePositiveInt(val, 0, 100000)),
});

export async function notificationsRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  // Get all notifications for current user
  fastify.get('/', async (request: any, reply) => {
    try {
      const query = getNotificationsQuerySchema.parse(request.query);

      const result = await notificationsService.getUserNotifications(request.user.id, {
        organizationId: query.organizationId,
        type: query.type,
        unreadOnly: query.unreadOnly,
        limit: query.limit,
        offset: query.offset,
      });

      return reply.send(result);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }

      throw error;
    }
  });

  // Polled by the bell of every visible tab
  fastify.get('/summary', async (request: any, reply) => {
    return reply.send(await notificationsService.getSummary(request.user.id));
  });

  // Mark notification as read
  fastify.put('/:id/read', async (request: any, reply) => {
    try {
      const { id } = notificationIdSchema.parse(request.params);

      await notificationsService.markAsRead(id, request.user.id);

      return reply.send({ success: true });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Invalid notification ID format',
        });
      }

      throw error;
    }
  });

  // Mark all notifications as read
  fastify.put('/read-all', async (request: any, reply) => {
    await notificationsService.markAllAsRead(request.user.id);

    return reply.send({ success: true });
  });

  // Delete all notifications, or those matching the filters
  fastify.delete('/all', async (request: any, reply) => {
    const filters = deleteQuerySchema.safeParse(request.query);
    if (!filters.success) {
      return reply.status(400).send({ error: 'Validation error', details: filters.error.issues });
    }
    const { before, ...rest } = filters.data;
    await notificationsService.deleteAllNotifications(request.user.id, {
      ...rest,
      before: before ? new Date(before) : undefined,
    });

    return reply.status(204).send();
  });

  // Delete a notification
  fastify.delete('/:id', async (request: any, reply) => {
    try {
      const { id } = notificationIdSchema.parse(request.params);

      await notificationsService.deleteNotification(id, request.user.id);

      return reply.status(204).send();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Invalid notification ID format',
        });
      }

      throw error;
    }
  });
}
