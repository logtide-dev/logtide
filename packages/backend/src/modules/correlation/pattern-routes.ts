/**
 * Identifier Pattern Management API Routes
 *
 * Endpoints for managing custom identifier patterns per organization:
 * - GET /v1/patterns - List all patterns for the organization
 * - GET /v1/patterns/defaults - Get default built-in patterns
 * - POST /v1/patterns - Create a new custom pattern
 * - PUT /v1/patterns/:id - Update a pattern
 * - DELETE /v1/patterns/:id - Delete a pattern
 * - POST /v1/patterns/test - Try a pattern on a text
 */

import type { FastifyInstance } from 'fastify';
import { db } from '../../database/index.js';
import { patternRegistry } from './pattern-registry.js';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import isSafeRegex from 'safe-regex2';
import { findInText } from '../../utils/regex/match-run.js';
import { context } from '@logtide/shared/context';
import { assertWithinLimit, withLimitLockWhenCapped } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';

const organizationsService = new OrganizationsService();

const TEST_RATE_LIMIT = {
  max: 60,
  timeWindow: '1 minute',
  // Per user, whatever session they use. Authentication runs before this.
  keyGenerator: (request: { user?: { id: string }; ip: string }) => `pattern-test:${request.user?.id ?? request.ip}`,
};

interface PatternParams {
  id: string;
}

interface CreatePatternBody {
  name: string;
  displayName: string;
  description?: string;
  pattern: string;
  fieldNames?: string[];
  enabled?: boolean;
  priority?: number;
}

interface UpdatePatternBody {
  displayName?: string;
  description?: string;
  pattern?: string;
  fieldNames?: string[];
  enabled?: boolean;
  priority?: number;
}

/**
 * Validate regex pattern for syntax, and refuse the ones known to be slow.
 * That a pattern passes does not prove it fast: whoever runs one bounds its cost
 * (see utils/regex/match-run.ts).
 * Returns a pre-compiled RegExp if valid, preventing regex injection
 *
 * Security measures:
 * 1. Pattern length limit prevents memory exhaustion
 * 2. Flag sanitization only allows safe flags (g, i, m, u)
 * 3. Lookahead/lookbehind and large quantifiers are refused
 * 4. safe-regex2 finds repeats inside repeats
 * 5. Compilation in try-catch catches malformed patterns
 */
function validateAndCompileRegex(
  pattern: string,
  flags?: string
): { valid: true; regex: RegExp } | { valid: false; error: string } {
  // 1. Limit pattern length to prevent memory exhaustion
  if (pattern.length > 500) {
    return { valid: false, error: 'Pattern too long (max 500 characters)' };
  }

  // 2. Sanitize flags - only allow safe flags (g, i, m, u)
  // Exclude: d (indices), s (dotAll), y (sticky) which can have security implications
  const safeFlags = (flags || '')
    .split('')
    .filter((f) => ['g', 'i', 'm', 'u'].includes(f))
    .join('');

  // 3. Check for dangerous regex features that can bypass safe-regex
  // Block lookahead/lookbehind assertions - they can be exploited for ReDoS
  if (/\(\?[=!<]/.test(pattern)) {
    return { valid: false, error: 'Lookahead/lookbehind assertions are not allowed' };
  }

  // Block excessively large quantifiers
  const quantifierMatch = pattern.match(/\{(\d+)(?:,(\d*))?\}/g);
  if (quantifierMatch) {
    for (const q of quantifierMatch) {
      const nums = q.match(/\{(\d+)(?:,(\d*))?\}/);
      if (nums) {
        const min = parseInt(nums[1], 10);
        const max = nums[2] !== undefined ? (nums[2] === '' ? Infinity : parseInt(nums[2], 10)) : min;
        if (min > 100 || max > 100) {
          return { valid: false, error: 'Quantifier range too large (max 100)' };
        }
      }
    }
  }

  // 4. Check for ReDoS vulnerabilities using safe-regex2
  // This prevents catastrophic backtracking attacks
  if (!isSafeRegex(pattern)) {
    return { valid: false, error: 'Regex pattern is vulnerable to ReDoS attacks' };
  }

  // 5. Compile with sanitized flags only
  try {
    const regex = new RegExp(pattern, safeFlags);
    return { valid: true, regex };
  } catch {
    return { valid: false, error: 'Invalid regex syntax' };
  }
}

/**
 * Validate regex pattern for syntax and ReDoS safety (legacy wrapper)
 */
function isValidRegex(pattern: string): { valid: boolean; error?: string } {
  const result = validateAndCompileRegex(pattern);
  if (result.valid) {
    return { valid: true };
  }
  return { valid: false, error: result.error };
}

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Get organization ID from user's organizations
 */
async function getUserOrganizationId(userId: string, requestedOrgId?: string): Promise<string | null> {
  // No silent fallback to "the user's first organization": that picked the newest org
  // the user belongs to, not the one on screen.
  if (!requestedOrgId) {
    throw Object.assign(new Error('organizationId is required'), { statusCode: 400 });
  }
  const organizations = await organizationsService.getUserOrganizations(userId);
  if (organizations.length === 0) return null;
  if (!uuidRegex.test(requestedOrgId)) return null;
  const org = organizations.find((o) => o.id === requestedOrgId);
  return org ? org.id : null;
}

export default async function patternRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  // Get all patterns for the organization (custom + defaults)
  fastify.get<{
    Querystring: { organizationId?: string };
  }>(
    '/v1/patterns',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            organizationId: { type: 'string' },
          },
        },
      },
    },
    async (request: any, reply) => {
      const organizationId = await getUserOrganizationId(
        request.user.id,
        request.query.organizationId
      );

      if (!organizationId) {
        return reply.status(403).send({
          success: false,
          error: 'No organization access',
        });
      }

      try {
        // Get custom patterns from DB
        const customPatterns = await db
          .selectFrom('identifier_patterns')
          .selectAll()
          .where('organization_id', '=', organizationId)
          .orderBy('priority', 'asc')
          .execute();

        // Get default patterns
        const defaultPatterns = patternRegistry.getDefaultPatterns();

        return reply.send({
          success: true,
          data: {
            custom: customPatterns.map((p) => ({
              id: p.id,
              name: p.name,
              displayName: p.display_name,
              description: p.description,
              pattern: p.pattern,
              fieldNames: p.field_names || [],
              enabled: p.enabled,
              priority: p.priority,
              isBuiltIn: false,
              createdAt: p.created_at,
              updatedAt: p.updated_at,
            })),
            defaults: defaultPatterns.map((p) => ({
              name: p.type,
              displayName: p.displayName,
              pattern: p.pattern.source,
              fieldNames: p.fieldNames,
              priority: p.priority,
              isBuiltIn: true,
            })),
          },
        });
      } catch (error) {
        console.error('[Patterns] Error listing patterns:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to list patterns',
        });
      }
    }
  );

  // Get default patterns only
  fastify.get('/v1/patterns/defaults', async (_request, reply) => {
    try {
      const defaultPatterns = patternRegistry.getDefaultPatterns();

      return reply.send({
        success: true,
        data: defaultPatterns.map((p) => ({
          name: p.type,
          displayName: p.displayName,
          pattern: p.pattern.source,
          fieldNames: p.fieldNames,
          priority: p.priority,
          isBuiltIn: true,
        })),
      });
    } catch (error) {
      console.error('[Patterns] Error getting defaults:', error);
      return reply.status(500).send({
        success: false,
        error: 'Failed to get default patterns',
      });
    }
  });

  // Create a new custom pattern
  fastify.post<{
    Body: CreatePatternBody;
    Querystring: { organizationId?: string };
  }>(
    '/v1/patterns',
    {
      schema: {
        body: {
          type: 'object',
          required: ['name', 'displayName', 'pattern'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 50, pattern: '^[a-z][a-z0-9_]*$' },
            displayName: { type: 'string', minLength: 1, maxLength: 100 },
            description: { type: 'string', maxLength: 500 },
            pattern: { type: 'string', minLength: 1, maxLength: 1000 },
            fieldNames: { type: 'array', items: { type: 'string' }, maxItems: 20 },
            enabled: { type: 'boolean', default: true },
            priority: { type: 'number', minimum: 1, maximum: 1000, default: 50 },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            organizationId: { type: 'string' },
          },
        },
      },
    },
    async (request: any, reply) => {
      const organizationId = await getUserOrganizationId(
        request.user.id,
        request.query.organizationId
      );

      if (!organizationId) {
        return reply.status(403).send({
          success: false,
          error: 'No organization access',
        });
      }
      if (!(await organizationsService.isOwnerOrAdmin(organizationId, request.user.id))) {
        return reply.status(403).send({
          success: false,
          error: 'Only organization owners and admins can change identifier patterns',
        });
      }

      const { name, displayName, description, pattern, fieldNames, enabled, priority } =
        request.body;

      // Validate regex pattern
      const regexValidation = isValidRegex(pattern);
      if (!regexValidation.valid) {
        return reply.status(400).send({
          success: false,
          error: regexValidation.error || 'Invalid regex pattern',
        });
      }

      try {
        // Check if pattern name already exists for this org
        const existing = await db
          .selectFrom('identifier_patterns')
          .select(['id'])
          .where('organization_id', '=', organizationId)
          .where('name', '=', name)
          .executeTakeFirst();

        if (existing) {
          return reply.status(409).send({
            success: false,
            error: 'A pattern with this name already exists',
          });
        }

        // Insert new pattern
        const newPattern = await withLimitLockWhenCapped(
          organizationId,
          'correlation.max_custom_patterns',
          async () => {
            await context.runAsSystem('patterns:create-limit-check', async () => {
              await context.with({ organizationId }, async () => {
                const count = await patternRegistry.countCustomPatterns(organizationId);
                await assertWithinLimit('correlation.max_custom_patterns', count);
              });
            });

            return db
              .insertInto('identifier_patterns')
              .values({
                organization_id: organizationId,
                name,
                display_name: displayName,
                description: description || null,
                pattern,
                field_names: fieldNames || [],
                enabled: enabled ?? true,
                priority: priority ?? 50,
              })
              .returningAll()
              .executeTakeFirstOrThrow();
          }
        );

        // Invalidate cache for this organization
        patternRegistry.invalidateCache(organizationId);

        return reply.status(201).send({
          success: true,
          data: {
            id: newPattern.id,
            name: newPattern.name,
            displayName: newPattern.display_name,
            description: newPattern.description,
            pattern: newPattern.pattern,
            fieldNames: newPattern.field_names || [],
            enabled: newPattern.enabled,
            priority: newPattern.priority,
            isBuiltIn: false,
            createdAt: newPattern.created_at,
            updatedAt: newPattern.updated_at,
          },
        });
      } catch (error) {
        if (error instanceof CapabilityError) throw error;
        console.error('[Patterns] Error creating pattern:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to create pattern',
        });
      }
    }
  );

  // Update a pattern
  fastify.put<{
    Params: PatternParams;
    Body: UpdatePatternBody;
    Querystring: { organizationId?: string };
  }>(
    '/v1/patterns/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
          },
        },
        body: {
          type: 'object',
          properties: {
            displayName: { type: 'string', minLength: 1, maxLength: 100 },
            description: { type: 'string', maxLength: 500 },
            pattern: { type: 'string', minLength: 1, maxLength: 1000 },
            fieldNames: { type: 'array', items: { type: 'string' }, maxItems: 20 },
            enabled: { type: 'boolean' },
            priority: { type: 'number', minimum: 1, maximum: 1000 },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            organizationId: { type: 'string' },
          },
        },
      },
    },
    async (request: any, reply) => {
      const { id } = request.params;

      const organizationId = await getUserOrganizationId(
        request.user.id,
        request.query.organizationId
      );

      if (!organizationId) {
        return reply.status(403).send({
          success: false,
          error: 'No organization access',
        });
      }
      if (!(await organizationsService.isOwnerOrAdmin(organizationId, request.user.id))) {
        return reply.status(403).send({
          success: false,
          error: 'Only organization owners and admins can change identifier patterns',
        });
      }

      // Get existing pattern
      const existing = await db
        .selectFrom('identifier_patterns')
        .selectAll()
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();

      if (!existing) {
        return reply.status(404).send({
          success: false,
          error: 'Pattern not found',
        });
      }

      const { displayName, description, pattern, fieldNames, enabled, priority } = request.body;

      // Validate regex pattern if provided
      if (pattern) {
        const regexValidation = isValidRegex(pattern);
        if (!regexValidation.valid) {
          return reply.status(400).send({
            success: false,
            error: regexValidation.error || 'Invalid regex pattern',
          });
        }
      }

      try {
        // Build update object
        const updates: Record<string, unknown> = {
          updated_at: new Date(),
        };
        if (displayName !== undefined) updates.display_name = displayName;
        if (description !== undefined) updates.description = description || null;
        if (pattern !== undefined) updates.pattern = pattern;
        if (fieldNames !== undefined) updates.field_names = fieldNames;
        if (enabled !== undefined) updates.enabled = enabled;
        if (priority !== undefined) updates.priority = priority;

        const updated = await db
          .updateTable('identifier_patterns')
          .set(updates)
          .where('id', '=', id)
          .where('organization_id', '=', organizationId)
          .returningAll()
          .executeTakeFirstOrThrow();

        // Invalidate cache for this organization
        patternRegistry.invalidateCache(organizationId);

        return reply.send({
          success: true,
          data: {
            id: updated.id,
            name: updated.name,
            displayName: updated.display_name,
            description: updated.description,
            pattern: updated.pattern,
            fieldNames: updated.field_names || [],
            enabled: updated.enabled,
            priority: updated.priority,
            isBuiltIn: false,
            createdAt: updated.created_at,
            updatedAt: updated.updated_at,
          },
        });
      } catch (error) {
        console.error('[Patterns] Error updating pattern:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to update pattern',
        });
      }
    }
  );

  // Delete a pattern
  fastify.delete<{
    Params: PatternParams;
    Querystring: { organizationId?: string };
  }>(
    '/v1/patterns/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            organizationId: { type: 'string' },
          },
        },
      },
    },
    async (request: any, reply) => {
      const { id } = request.params;

      const organizationId = await getUserOrganizationId(
        request.user.id,
        request.query.organizationId
      );

      if (!organizationId) {
        return reply.status(403).send({
          success: false,
          error: 'No organization access',
        });
      }
      if (!(await organizationsService.isOwnerOrAdmin(organizationId, request.user.id))) {
        return reply.status(403).send({
          success: false,
          error: 'Only organization owners and admins can change identifier patterns',
        });
      }

      try {
        // Check if pattern exists and belongs to this org
        const existing = await db
          .selectFrom('identifier_patterns')
          .select(['id'])
          .where('id', '=', id)
          .where('organization_id', '=', organizationId)
          .executeTakeFirst();

        if (!existing) {
          return reply.status(404).send({
            success: false,
            error: 'Pattern not found',
          });
        }

        // Delete the pattern
        await db
          .deleteFrom('identifier_patterns')
          .where('id', '=', id)
          .where('organization_id', '=', organizationId)
          .execute();

        // Invalidate cache for this organization
        patternRegistry.invalidateCache(organizationId);

        return reply.send({
          success: true,
          message: 'Pattern deleted',
        });
      } catch (error) {
        console.error('[Patterns] Error deleting pattern:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to delete pattern',
        });
      }
    }
  );

  // Test a pattern against sample text
  fastify.post<{
    Body: { pattern: string; text: string };
    Querystring: { organizationId?: string };
  }>(
    '/v1/patterns/test',
    {
      config: { rateLimit: TEST_RATE_LIMIT },
      schema: {
        querystring: {
          type: 'object',
          properties: {
            organizationId: { type: 'string' },
          },
        },
        body: {
          type: 'object',
          required: ['pattern', 'text'],
          properties: {
            pattern: { type: 'string', minLength: 1, maxLength: 1000 },
            text: { type: 'string', minLength: 1, maxLength: 10000 },
          },
        },
      },
    },
    async (request: any, reply) => {
      const { pattern, text } = request.body;
      const organizationId = await getUserOrganizationId(request.user.id, request.query.organizationId);
      if (!organizationId) {
        return reply.status(403).send({
          success: false,
          error: 'No organization access',
        });
      }

      // The same checks as for saving it. The search itself runs on a thread, with a time limit.
      const regexValidation = validateAndCompileRegex(pattern, 'gi');
      if (!regexValidation.valid) {
        return reply.status(400).send({
          success: false,
          error: regexValidation.error || 'Invalid regex pattern',
        });
      }

      try {
        const { source, flags } = regexValidation.regex;
        const result = await findInText(organizationId, { source, flags }, text, 100);
        if (result.outcome === 'busy') {
          return reply.status(503).send({ success: false, error: 'The server is busy, try again in a moment' });
        }
        if (result.outcome !== 'ok') {
          return reply.status(400).send({ success: false, error: 'The pattern takes too long on this text' });
        }
        const matches = result.texts;

        return reply.send({
          success: true,
          data: {
            matches,
            count: matches.length,
          },
        });
      } catch (error) {
        console.error('[Patterns] Error testing pattern:', error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to test pattern',
        });
      }
    }
  );
}
