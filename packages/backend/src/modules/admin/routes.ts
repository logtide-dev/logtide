import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getIngestionStats, INGESTION_RANGES, type IngestionRange } from './ingestion-stats.js';
import { adminService, AdminConflictError, AdminNotFoundError } from './service.js';
import { validateUuidParams } from './params.js';
import {
    AdminBadRequestError,
    ORGANIZATION_SORTS,
    PROJECT_SORTS,
    USER_SORTS,
    parseListQuery,
    parseProjectFilters,
    parseUserFilters,
} from './list-query.js';
import { authenticate } from '../auth/middleware.js';
import { requireAdmin } from './middleware.js';
import { auditLogService } from '../audit-log/index.js';
import { db } from '../../database/connection.js';
import { assertStrongPassword, WeakPasswordError } from '../../lib/password-policy.js';
import { getOtlpGrpcState } from '../otlp/grpc/state.js';
import { hasIgnoredProxy } from '../../utils/ignored-proxy.js';
import { sendTestEmail } from '../../lib/mailer.js';
import { getEmailStatus, scrubEmailError } from '../../lib/email-status.js';

const userLimitOverrideSchema = z.union([
    z.literal('default'),
    z.literal('unlimited'),
    z.number().int().min(0).max(100000),
]);

const userOrganizationLimitsSchema = z
    .object({
        maxOwned: userLimitOverrideSchema.optional(),
        maxCreationsPerMonth: userLimitOverrideSchema.optional(),
    })
    .strict();

/** Map typed service errors to 404/409; anything else is a 500 with `fallback`. */
function sendServiceError(reply: FastifyReply, error: unknown, fallback: string) {
    if (error instanceof AdminBadRequestError) {
        return reply.status(400).send({ error: error.message });
    }
    if (error instanceof AdminNotFoundError) {
        return reply.status(404).send({ error: error.message });
    }
    if (error instanceof AdminConflictError) {
        return reply.status(409).send({ error: error.message });
    }
    return reply.status(500).send({ error: fallback });
}

export async function adminRoutes(fastify: FastifyInstance) {
    // All routes require session authentication + admin role
    fastify.addHook('onRequest', authenticate);
    fastify.addHook('onRequest', requireAdmin);
    // Malformed entity ids are a client error (400), not a DB error (500)
    fastify.addHook('preValidation', validateUuidParams);

    // Apply rate limiting to admin routes (100 requests per minute)
    const rateLimitConfig = {
        max: 100,
        timeWindow: '1 minute',
    };

    // GET /api/v1/admin/email/status - SMTP settings and outcome of the latest sends
    fastify.get('/email/status', { config: { rateLimit: rateLimitConfig } }, async (_request, reply) => {
        return reply.send(await getEmailStatus());
    });

    // POST /api/v1/admin/email/test - Send a test email to the calling admin, never elsewhere
    fastify.post(
        '/email/test',
        { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
        async (request: any, reply) => {
            const to: string | undefined = request.user?.email;
            if (!to) {
                return reply.status(400).send({ error: 'Sign in as a user with an email address to send a test' });
            }
            if (!(await getEmailStatus()).configured) {
                return reply.status(409).send({ error: 'SMTP is not configured on this server' });
            }
            try {
                await sendTestEmail(to);
                return reply.send({ success: true, to });
            } catch (error) {
                return reply.status(502).send({ error: scrubEmailError(error) });
            }
        }
    );

    // GET /api/v1/admin/stats/system - System-wide statistics
    fastify.get(
        '/stats/system',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getSystemStats();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting system stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve system statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/database - Database statistics
    fastify.get(
        '/stats/database',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getDatabaseStats();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting database stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve database statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/logs - Log statistics
    fastify.get(
        '/stats/logs',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getLogsStats();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting logs stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve log statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/performance - Performance metrics
    fastify.get(
        '/stats/performance',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getPerformanceStats();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting performance stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve performance statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/alerts - Alert system statistics
    fastify.get(
        '/stats/alerts',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getAlertsStats();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting alerts stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve alert statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/redis - Redis statistics
    fastify.get(
        '/stats/redis',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getRedisStats();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting redis stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve Redis statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/health - Health check
    fastify.get(
        '/stats/health',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getHealthStats();
                // Of the instance that answers.
                return reply.send({ ...stats, otlpGrpc: getOtlpGrpcState(), ignoredProxy: hasIgnoredProxy() });
            } catch (error) {
                console.error('Error getting health stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve health statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/ingestion-health - Ingestion health counters (24h)
    fastify.get(
        '/stats/ingestion-health',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getIngestionHealthStats();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting ingestion health stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve ingestion health statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/ingestion?range=1h|24h|7d|30d - Received volume of the whole instance
    fastify.get(
        '/stats/ingestion',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            const { range = '24h' } = request.query as { range?: string };
            if (!Object.hasOwn(INGESTION_RANGES, range)) {
                return reply.status(400).send({ error: 'Invalid range parameter (1h, 24h, 7d, 30d)' });
            }
            try {
                return reply.send(await getIngestionStats(range as IngestionRange));
            } catch (error) {
                console.error('Error getting ingestion stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve ingestion statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/users - List all users with pagination and search
    fastify.get(
        '/users',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            try {
                const q = parseListQuery(request.query, USER_SORTS);
                const filters = parseUserFilters(q.raw);
                const result = await adminService.getUsers(q.page, q.limit, q.search, {
                    sort: q.sort,
                    order: q.order,
                    ...filters,
                });

                return reply.send(result);
            } catch (error) {
                console.error('Error getting users:', error);
                return sendServiceError(reply, error, 'Failed to retrieve users');
            }
        }
    );

    // POST /api/v1/admin/users - Create a new user (admin provisioning)
    fastify.post(
        '/users',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            try {
                const { email, name, password, is_admin } = request.body as {
                    email?: string;
                    name?: string;
                    password?: string;
                    is_admin?: boolean;
                };

                if (
                    !email ||
                    typeof email !== 'string' ||
                    email.length > 254 ||
                    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
                ) {
                    return reply.status(400).send({ error: 'A valid email is required' });
                }

                if (!name || typeof name !== 'string' || name.trim().length < 1) {
                    return reply.status(400).send({ error: 'Name is required' });
                }

                if (!password || typeof password !== 'string') {
                    return reply.status(400).send({ error: 'Password is required' });
                }

                try {
                    assertStrongPassword(password, { email, name });
                } catch (weak) {
                    if (weak instanceof WeakPasswordError) {
                        return reply.status(400).send({ error: weak.message });
                    }
                    throw weak;
                }

                const user = await adminService.createUser({
                    email: email.toLowerCase().trim(),
                    name: name.trim(),
                    password,
                    is_admin: is_admin === true,
                });

                await auditLogService.record({
                    action: 'user.created',
                    target: { type: 'user', id: user.id },
                    organizationId: null,
                    metadata: { targetEmail: user.email, is_admin: user.is_admin },
                });

                return reply.status(201).send({
                    message: 'User created successfully',
                    user,
                });
            } catch (error: any) {
                console.error('Error creating user:', error);
                if (error?.message === 'User with this email already exists') {
                    return reply.status(409).send({ error: error.message });
                }
                return reply.status(500).send({ error: 'Failed to create user' });
            }
        }
    );

    // GET /api/v1/admin/users/:id - Get user details
    fastify.get(
        '/users/:id',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            try {
                const { id } = request.params as { id: string };
                const user = await adminService.getUserDetails(id);

                if (!user) {
                    return reply.status(404).send({
                        error: 'User not found',
                    });
                }

                return reply.send(user);
            } catch (error) {
                console.error('Error getting user details:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve user details',
                });
            }
        }
    );

    // PATCH /api/v1/admin/users/:id/status - Enable/Disable user
    fastify.patch(
        '/users/:id/status',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            try {
                const { id } = request.params as { id: string };
                const { disabled } = request.body as { disabled: boolean };

                if (typeof disabled !== 'boolean') {
                    return reply.status(400).send({
                        error: 'disabled field must be a boolean',
                    });
                }

                const actorId = (request as any).user?.id as string | undefined;
                const user = await adminService.updateUserStatus(id, disabled, actorId);

                await auditLogService.record({
                    action: disabled ? 'user.disabled' : 'user.enabled',
                    target: { type: 'user', id },
                    organizationId: null,
                    metadata: { targetEmail: user.email },
                });

                return reply.send({
                    message: `User ${disabled ? 'disabled' : 'enabled'} successfully`,
                    user,
                });
            } catch (error) {
                console.error('Error updating user status:', error);
                return sendServiceError(reply, error, 'Failed to update user status');
            }
        }
    );

    // PATCH /api/v1/admin/users/:id/role - Update user admin role
    fastify.patch(
        '/users/:id/role',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            try {
                const { id } = request.params as { id: string };
                const { is_admin } = request.body as { is_admin: boolean };

                if (typeof is_admin !== 'boolean') {
                    return reply.status(400).send({
                        error: 'is_admin field must be a boolean',
                    });
                }

                // Prevent admin from demoting themselves
                const currentUser = (request as any).user;
                if (currentUser?.id === id && !is_admin) {
                    return reply.status(400).send({
                        error: 'Cannot remove admin role from yourself',
                    });
                }

                const user = await adminService.updateUserRole(id, is_admin);

                await auditLogService.record({
                    action: 'user.role_changed',
                    target: { type: 'user', id },
                    organizationId: null,
                    metadata: { is_admin, targetEmail: user.email, via: 'admin' },
                });

                return reply.send({
                    message: `User ${is_admin ? 'promoted to admin' : 'demoted from admin'} successfully`,
                    user,
                });
            } catch (error) {
                console.error('Error updating user role:', error);
                return sendServiceError(reply, error, 'Failed to update user role');
            }
        }
    );

    // PATCH /api/v1/admin/users/:id/organization-limits - Per-user organization limits
    // Each field is 'default' (instance setting), 'unlimited' or a number >= 0.
    fastify.patch(
        '/users/:id/organization-limits',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            const { id } = request.params as { id: string };
            const parsed = userOrganizationLimitsSchema.safeParse(request.body);
            if (!parsed.success) {
                return reply.status(400).send({
                    error: "Each limit must be 'default', 'unlimited' or a whole number from 0 to 100000",
                });
            }

            try {
                const result = await adminService.updateUserOrganizationLimits(id, parsed.data);

                await auditLogService.record({
                    action: 'user.organization_limits_changed',
                    target: { type: 'user', id },
                    organizationId: null,
                    metadata: {
                        targetEmail: result.email,
                        previous: result.previous,
                        current: result.organizationLimits.overrides,
                    },
                });

                return reply.send({ organizationLimits: result.organizationLimits });
            } catch (error) {
                console.error('Error updating user organization limits:', error);
                return sendServiceError(reply, error, 'Failed to update organization limits');
            }
        }
    );

    // POST /api/v1/admin/users/:id/reset-password - Reset user password
    fastify.post(
        '/users/:id/reset-password',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            try {
                const { id } = request.params as { id: string };
                const { newPassword } = request.body as { newPassword: string };

                if (!newPassword || typeof newPassword !== 'string') {
                    return reply.status(400).send({ error: 'Password is required' });
                }

                const target = await db
                    .selectFrom('users')
                    .select(['email', 'name'])
                    .where('id', '=', id)
                    .executeTakeFirst();
                if (!target) {
                    return reply.status(404).send({ error: 'User not found' });
                }
                try {
                    assertStrongPassword(newPassword, target);
                } catch (weak) {
                    if (weak instanceof WeakPasswordError) {
                        return reply.status(400).send({ error: weak.message });
                    }
                    throw weak;
                }

                const user = await adminService.resetUserPassword(id, newPassword);

                await auditLogService.record({
                    action: 'user.password_reset',
                    target: { type: 'user', id },
                    organizationId: null,
                    metadata: { targetEmail: user.email },
                });

                return reply.send({
                    message: 'Password reset successfully',
                    user,
                });
            } catch (error) {
                console.error('Error resetting password:', error);
                return sendServiceError(reply, error, 'Failed to reset password');
            }
        }
    );

    // Organization Management Routes
    // GET /api/v1/admin/organizations - List organizations
    fastify.get(
        '/organizations',
        {
            preHandler: [authenticate, requireAdmin],
            config: {
                rateLimit: {
                    max: 100,
                    timeWindow: '1 minute',
                },
            },
        },
        async (request, reply) => {
            try {
                const q = parseListQuery(request.query, ORGANIZATION_SORTS);
                const result = await adminService.getOrganizations(q.page, q.limit, q.search, {
                    sort: q.sort,
                    order: q.order,
                });

                return reply.send(result);
            } catch (error: any) {
                console.error('Error fetching organizations:', error);
                return sendServiceError(reply, error, 'Failed to fetch organizations');
            }
        }
    );

    // GET /api/v1/admin/organizations/:id - Get organization details
    fastify.get(
        '/organizations/:id',
        {
            preHandler: [authenticate, requireAdmin],
            config: {
                rateLimit: {
                    max: 100,
                    timeWindow: '1 minute',
                },
            },
        },
        async (request, reply) => {
            try {
                const { id } = request.params as { id: string };
                const org = await adminService.getOrganizationDetails(id);
                return reply.send(org);
            } catch (error: any) {
                console.error('Error fetching organization details:', error);
                if (error.message === 'Organization not found') {
                    return reply.status(404).send({ error: error.message });
                }
                return reply.status(500).send({
                    error: 'Failed to fetch organization details',
                });
            }
        }
    );

    // DELETE /api/v1/admin/organizations/:id - Delete organization
    fastify.delete(
        '/organizations/:id',
        {
            preHandler: [authenticate, requireAdmin],
            config: {
                rateLimit: {
                    max: 100,
                    timeWindow: '1 minute',
                },
            },
        },
        async (request, reply) => {
            try {
                const { id } = request.params as { id: string };
                const result = await adminService.deleteOrganization(id);

                await auditLogService.record({
                    action: 'org.deleted',
                    target: { type: 'organization', id },
                    organizationId: id,
                    metadata: { via: 'admin' },
                });

                return reply.send(result);
            } catch (error: any) {
                console.error('Error deleting organization:', error);
                return sendServiceError(reply, error, 'Failed to delete organization');
            }
        }
    );

    // Project Management Routes
    // GET /api/v1/admin/projects - List projects
    fastify.get(
        '/projects',
        {
            preHandler: [authenticate, requireAdmin],
            config: {
                rateLimit: {
                    max: 100,
                    timeWindow: '1 minute',
                },
            },
        },
        async (request, reply) => {
            try {
                const q = parseListQuery(request.query, PROJECT_SORTS);
                const filters = parseProjectFilters(q.raw);
                const result = await adminService.getProjects(q.page, q.limit, q.search, {
                    sort: q.sort,
                    order: q.order,
                    ...filters,
                });

                return reply.send(result);
            } catch (error: any) {
                console.error('Error fetching projects:', error);
                return sendServiceError(reply, error, 'Failed to fetch projects');
            }
        }
    );

    // GET /api/v1/admin/projects/summary - Instance-wide totals for the projects page
    fastify.get(
        '/projects/summary',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                return reply.send(await adminService.getProjectsSummary());
            } catch (error) {
                console.error('Error fetching projects summary:', error);
                return sendServiceError(reply, error, 'Failed to fetch projects summary');
            }
        }
    );

    // GET /api/v1/admin/projects/:id - Get project details
    fastify.get(
        '/projects/:id',
        {
            preHandler: [authenticate, requireAdmin],
            config: {
                rateLimit: {
                    max: 100,
                    timeWindow: '1 minute',
                },
            },
        },
        async (request, reply) => {
            try {
                const { id } = request.params as { id: string };
                const project = await adminService.getProjectDetails(id);
                return reply.send(project);
            } catch (error: any) {
                console.error('Error fetching project details:', error);
                if (error.message === 'Project not found') {
                    return reply.status(404).send({ error: error.message });
                }
                return reply.status(500).send({
                    error: 'Failed to fetch project details',
                });
            }
        }
    );

    // DELETE /api/v1/admin/projects/:id - Delete project
    fastify.delete(
        '/projects/:id',
        {
            preHandler: [authenticate, requireAdmin],
            config: {
                rateLimit: {
                    max: 100,
                    timeWindow: '1 minute',
                },
            },
        },
        async (request, reply) => {
            try {
                const { id } = request.params as { id: string };
                const result = await adminService.deleteProject(id);

                if (!result.alreadyDeleted) {
                    // Same audit action as the user-facing (soft) delete
                    await auditLogService.record({
                        action: 'project.soft_delete',
                        target: { type: 'project', id },
                        organizationId: result.organizationId,
                        metadata: { via: 'admin' },
                    });
                }

                return reply.send(result);
            } catch (error: any) {
                console.error('Error deleting project:', error);
                return sendServiceError(reply, error, 'Failed to delete project');
            }
        }
    );

    // GET /api/v1/admin/stats/platform-timeline - Platform activity timeline
    fastify.get(
        '/stats/platform-timeline',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            try {
                const { hours: hoursParam = '24' } = request.query as { hours?: string };
                const hours = parseInt(hoursParam);
                if (isNaN(hours) || hours < 1 || hours > 168) {
                    return reply.status(400).send({ error: 'Invalid hours parameter (1-168)' });
                }
                const stats = await adminService.getPlatformTimeline(hours);
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting platform timeline:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve platform timeline',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/active-issues - Active issues summary
    fastify.get(
        '/stats/active-issues',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getActiveIssues();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting active issues:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve active issues',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/compression - Compression statistics for all hypertables
    fastify.get(
        '/stats/compression',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getCompressionStats();
                return reply.send({ hypertables: stats });
            } catch (error) {
                console.error('Error getting compression stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve compression statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/continuous-aggregates - Continuous aggregate health
    fastify.get(
        '/stats/continuous-aggregates',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getAggregateStats();
                return reply.send({ aggregates: stats });
            } catch (error) {
                console.error('Error getting aggregate stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve continuous aggregate statistics',
                });
            }
        }
    );

    // GET /api/v1/admin/stats/slow-queries - Slow/active queries
    fastify.get(
        '/stats/slow-queries',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getSlowQueries();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting slow queries:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve slow queries',
                });
            }
        }
    );

    // GET /api/v1/admin/version-check - Check for new releases on GitHub
    fastify.get(
        '/version-check',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const result = await adminService.checkVersion();
                return reply.send(result);
            } catch (error) {
                console.error('Error checking version:', error);
                return reply.status(500).send({
                    error: 'Failed to check for updates',
                });
            }
        }
    );

    // Cache Management Routes
    // GET /api/v1/admin/cache/stats - Get cache statistics
    fastify.get(
        '/cache/stats',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const stats = await adminService.getCacheStats();
                return reply.send(stats);
            } catch (error) {
                console.error('Error getting cache stats:', error);
                return reply.status(500).send({
                    error: 'Failed to retrieve cache statistics',
                });
            }
        }
    );

    // POST /api/v1/admin/cache/clear - Clear all caches
    fastify.post(
        '/cache/clear',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (_request, reply) => {
            try {
                const result = await adminService.clearCache();
                return reply.send({
                    message: 'Cache cleared successfully',
                    ...result,
                });
            } catch (error) {
                console.error('Error clearing cache:', error);
                return reply.status(500).send({
                    error: 'Failed to clear cache',
                });
            }
        }
    );

    // POST /api/v1/admin/cache/invalidate/:projectId - Invalidate project cache
    fastify.post(
        '/cache/invalidate/:projectId',
        {
            config: {
                rateLimit: rateLimitConfig,
            },
        },
        async (request, reply) => {
            try {
                const { projectId } = request.params as { projectId: string };
                await adminService.invalidateProjectCache(projectId);
                return reply.send({
                    message: `Cache invalidated for project ${projectId}`,
                });
            } catch (error) {
                console.error('Error invalidating project cache:', error);
                return reply.status(500).send({
                    error: 'Failed to invalidate project cache',
                });
            }
        }
    );
}
