import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { invitationsService } from './service.js';
import { authenticate } from '../auth/middleware.js';
import { keyByIp } from '../../utils/rate-limit-key.js';
import type { OrgRole } from '@logtide/shared';
import { auditLogService } from '../audit-log/index.js';
import { context } from '@logtide/shared/context';
import { assertWithinLimit, withLimitLockWhenCapped } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';

async function assertSeatAvailable(
  organizationId: string,
  count: (organizationId: string) => Promise<number>,
  adding: number
): Promise<void> {
  await context.runAsSystem('members:limit-check', async () => {
    await context.with({ organizationId }, async () => {
      await assertWithinLimit('members.max', await count(organizationId), adding);
    });
  });
}

const organizationIdSchema = z.object({
  organizationId: z.string().guid('Invalid organization ID format'),
});

const invitationIdSchema = z.object({
  organizationId: z.string().guid('Invalid organization ID format'),
  invitationId: z.string().guid('Invalid invitation ID format'),
});

const inviteUserSchema = z.object({
  email: z.string().email('Invalid email address'),
  role: z.enum(['admin', 'member']).default('member'),
});

const acceptInvitationSchema = z.object({
  token: z.string().min(1, 'Token is required'),
});

export async function invitationsRoutes(fastify: FastifyInstance) {
  // Get invitation details by token (public - for accept page preview)
  fastify.get('/token/:token', { config: { rateLimit: { keyGenerator: keyByIp } } }, async (request: any, reply) => {
    try {
      const { token } = z.object({ token: z.string().min(1) }).parse(request.params);

      const result = await invitationsService.getInvitationByToken(token);

      if (!result) {
        return reply.status(404).send({
          error: 'Invitation not found or expired',
        });
      }

      // Don't expose sensitive info, just what's needed for the accept page
      return reply.send({
        email: result.invitation.email,
        role: result.invitation.role,
        organizationName: result.organizationName,
        inviterName: result.inviterName,
        expiresAt: result.invitation.expiresAt,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Invalid token format',
        });
      }

      throw error;
    }
  });

  // Accept invitation (requires auth - user must be logged in)
  fastify.post('/accept', { onRequest: authenticate, config: { rateLimit: { keyGenerator: keyByIp } } }, async (request: any, reply) => {
    try {
      const { token } = acceptInvitationSchema.parse(request.body);

      // The organization is only known once the token is resolved. Unknown or
      // expired tokens skip the limit and get their usual error from the service.
      const found = await invitationsService.getInvitationByToken(token);
      const organizationId = found?.invitation.organizationId;
      const expired = !!found && found.invitation.expiresAt.getTime() < Date.now();

      const accepted = () =>
        invitationsService.acceptInvitation({ token, userId: request.user.id });

      const result =
        organizationId && !expired
          ? await withLimitLockWhenCapped(organizationId, 'members.max', async () => {
              await assertSeatAvailable(
                organizationId,
                (o) => invitationsService.countMembers(o),
                1
              );
              return accepted();
            })
          : await accepted();

      await auditLogService.record({
        action: 'user.invite_accepted',
        target: { type: 'invitation', id: null },
        organizationId: result.organizationId,
      });

      return reply.send({
        success: true,
        organizationId: result.organizationId,
        role: result.role,
      });
    } catch (error) {
      if (error instanceof CapabilityError) throw error;

      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }

      if (error instanceof Error) {
        if (error.message.includes('Invalid or already accepted')) {
          return reply.status(404).send({
            error: error.message,
          });
        }
        if (error.message.includes('expired')) {
          return reply.status(410).send({
            error: error.message,
          });
        }
        if (error.message.includes('different email')) {
          return reply.status(403).send({
            error: error.message,
          });
        }
        if (error.message.includes('already a member')) {
          return reply.status(409).send({
            error: error.message,
          });
        }
      }

      throw error;
    }
  });

  // All routes below require authentication
  fastify.register(async (authRoutes) => {
    authRoutes.addHook('onRequest', authenticate);

    // Invite a user to organization
    authRoutes.post('/:organizationId/invite', async (request: any, reply) => {
      try {
        const { organizationId } = organizationIdSchema.parse(request.params);
        const body = inviteUserSchema.parse(request.body);

        // A repeat invitation takes no new seat (inviteUser rejects it with a
        // 409), so it must never be answered with the limit error.
        const repeat = await invitationsService.hasPendingInvitation(organizationId, body.email);

        const input = {
          organizationId,
          email: body.email,
          role: body.role as OrgRole,
          invitedBy: request.user.id,
        };

        // The limit is only checked for callers who may invite. Anyone else goes
        // straight to inviteUser and gets its permission error, so the member
        // count of an organization is never revealed to them.
        const mayInvite = await invitationsService.canInvite(request.user.id, organizationId);
        const result = mayInvite
          ? await withLimitLockWhenCapped(organizationId, 'members.max', async () => {
              await assertSeatAvailable(
                organizationId,
                (o) => invitationsService.countSeats(o),
                repeat ? 0 : 1
              );
              return invitationsService.inviteUser(input);
            })
          : await invitationsService.inviteUser(input);

        await auditLogService.record({
          action: 'user.invited',
          target: { type: 'invitation', id: result.invitation?.id ?? null },
          organizationId,
          metadata: { email: body.email, role: body.role },
        });

        return reply.status(201).send(result);
      } catch (error) {
        if (error instanceof CapabilityError) throw error;

        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }

        if (error instanceof Error) {
          if (error.message.includes('Only owners and admins') || error.message.includes('Only the organization owner')) {
            return reply.status(403).send({
              error: error.message,
            });
          }
          if (error.message.includes('already a member')) {
            return reply.status(409).send({
              error: error.message,
            });
          }
          if (error.message.includes('already been sent')) {
            return reply.status(409).send({
              error: error.message,
            });
          }
          if (error.message.includes('Email server is not configured')) {
            return reply.status(503).send({
              error: error.message,
            });
          }
        }

        throw error;
      }
    });

    // Get pending invitations for organization
    authRoutes.get('/:organizationId', async (request: any, reply) => {
      try {
        const { organizationId } = organizationIdSchema.parse(request.params);

        const invitations = await invitationsService.getPendingInvitations(
          organizationId,
          request.user.id
        );

        return reply.send({ invitations });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Invalid organization ID format',
          });
        }

        if (error instanceof Error) {
          if (error.message.includes('Only owners and admins')) {
            return reply.status(403).send({
              error: error.message,
            });
          }
        }

        throw error;
      }
    });

    // Revoke a pending invitation
    authRoutes.delete('/:organizationId/:invitationId', async (request: any, reply) => {
      try {
        const { organizationId, invitationId } = invitationIdSchema.parse(request.params);

        await invitationsService.revokeInvitation(invitationId, request.user.id, organizationId);

        await auditLogService.record({
          action: 'user.invite_revoked',
          target: { type: 'invitation', id: invitationId },
          organizationId,
        });

        return reply.status(204).send();
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Invalid ID format',
          });
        }

        if (error instanceof Error) {
          if (error.message.includes('Only owners and admins')) {
            return reply.status(403).send({
              error: error.message,
            });
          }
          if (error.message.includes('not found or already accepted')) {
            return reply.status(404).send({
              error: error.message,
            });
          }
        }

        throw error;
      }
    });

    // Resend a pending invitation
    authRoutes.post('/:organizationId/:invitationId/resend', async (request: any, reply) => {
      try {
        const { organizationId, invitationId } = invitationIdSchema.parse(request.params);

        const resend = () =>
          invitationsService.resendInvitation(invitationId, request.user.id, organizationId);

        // An expired invitation holds no seat, so reviving it takes one. A
        // pending one adds nothing. Permission first, as in the invite route.
        const mayInvite = await invitationsService.canInvite(request.user.id, organizationId);
        const revives =
          mayInvite && (await invitationsService.isInvitationExpired(organizationId, invitationId));
        const result = revives
          ? await withLimitLockWhenCapped(organizationId, 'members.max', async () => {
              await assertSeatAvailable(
                organizationId,
                (o) => invitationsService.countSeats(o),
                1
              );
              return resend();
            })
          : await resend();

        await auditLogService.record({
          action: 'user.invite_resent',
          target: { type: 'invitation', id: invitationId },
          organizationId,
        });

        // Email is queued in the service

        return reply.send({
          success: true,
          message: `Invitation resent to ${result.email}`,
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Invalid ID format',
          });
        }

        if (error instanceof Error) {
          if (error.message.includes('Only owners and admins')) {
            return reply.status(403).send({
              error: error.message,
            });
          }
          if (error.message.includes('not found or already accepted')) {
            return reply.status(404).send({
              error: error.message,
            });
          }
          if (error.message.includes('Email server is not configured')) {
            return reply.status(503).send({
              error: error.message,
            });
          }
        }

        throw error;
      }
    });
  });
}
