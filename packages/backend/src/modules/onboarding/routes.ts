import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { onboardingService, OnboardingScopeError, ONBOARDING_STEPS } from './service.js';
import { authenticate } from '../auth/middleware.js';
import { boundedRecord } from '../../utils/input-limits.js';

const updateOnboardingSchema = z.object({
  checklistItems: boundedRecord(z.boolean(), 100, 'At most 100 checklist items').optional(),
  checklistCollapsed: z.boolean().optional(),
  checklistDismissed: z.boolean().optional(),
  tutorialCompleted: z.boolean().optional(),
  tutorialStep: z.number().int().min(0).optional(),
  tutorialSkipped: z.boolean().optional(),
  step: z.enum(ONBOARDING_STEPS).nullable().optional(),
  organizationId: z.string().guid().nullable().optional(),
  projectId: z.string().guid().nullable().optional(),
});

const completeItemSchema = z.object({
  itemId: z.string().min(1).max(100),
});

export async function onboardingRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  // Get current onboarding state
  fastify.get('/', async (request: any, reply) => {
    const state = await onboardingService.getOnboardingState(request.user.id);
    return reply.send(state);
  });

  // Update onboarding state
  fastify.put('/', async (request: any, reply) => {
    try {
      const updates = updateOnboardingSchema.parse(request.body);
      const state = await onboardingService.updateOnboardingState(request.user.id, updates);
      return reply.send(state);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }
      if (error instanceof OnboardingScopeError) {
        return reply.status(404).send({ error: 'Organization or project not found' });
      }

      throw error;
    }
  });

  // Complete a checklist item
  fastify.post('/checklist/complete', async (request: any, reply) => {
    try {
      const { itemId } = completeItemSchema.parse(request.body);
      const state = await onboardingService.completeChecklistItem(request.user.id, itemId);
      return reply.send(state);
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

  // Reset onboarding state (restart tutorial)
  fastify.post('/reset', async (request: any, reply) => {
    const state = await onboardingService.resetOnboardingState(request.user.id);
    return reply.send(state);
  });
}
