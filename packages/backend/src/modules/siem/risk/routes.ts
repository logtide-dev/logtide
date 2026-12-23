/**
 * Risk score of entities. The score of a user is about a person: only owners
 * turn it on, and only owners and admins see it.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db } from '../../../database/connection.js';
import { auditLogService } from '../../audit-log/service.js';
import type { AuditAction } from '../../audit-log/actions.js';
import { listParam } from '../../incidents/query-params.js';
import { entityForMembers, withoutPersonIncidents } from '../../incidents/people.js';
import { OrganizationsService } from '../../organizations/service.js';
import { parseRange } from '../grouping/address.js';
import { entityDetail, forgetEntities, listEntities, resetEntity } from './entities.js';
import { createGroup, deleteGroup, listGroups, updateGroup } from './groups.js';
import { loadRiskSettings, saveRiskSettings, scoredSince, type RiskSettings } from './settings.js';
import type { EntityType } from './types.js';

const organizationsService = new OrganizationsService();

const TYPES = ['ip', 'host', 'user'] as const;
const MAX_MEMBERS = 500;
const MAX_WILDCARDS = 5;
const MAX_GROUPS = 100;
/** Members with a `*`, over all the groups of an organization: each is tried on every entity. */
const MAX_PATTERNS = 500;

const patterns = (members: string[]) => members.filter((m) => m.includes('*')).length;

const READ = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
const COSTLY = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
const WRITE = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

// Postgres cannot store or compare a NUL.
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !v.includes('\u0000'), { message: 'Invalid character' });

const orgSchema = z.object({ organizationId: z.string().guid() });
const idSchema = z.object({ id: z.string().guid() });
const entitySchema = orgSchema.extend({
  projectId: z.string().guid().optional(),
  type: z.enum(TYPES),
  value: text(300),
});
const listSchema = orgSchema.extend({
  projectId: listParam(z.string().guid()),
  type: listParam(z.enum(TYPES)),
  search: text(300).optional(),
  includeExcluded: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const detailSchema = entitySchema.extend({ limit: z.coerce.number().int().min(1).max(1000).default(200) });
const resetSchema = entitySchema.extend({ reason: z.string().trim().pipe(text(500)) });
const settingsSchema = orgSchema.extend({
  entitiesEnabled: z.boolean().optional(),
  usersEnabled: z.boolean().optional(),
});
const groupSchema = orgSchema
  .extend({
    name: z.string().trim().pipe(text(100)),
    entityType: z.enum(TYPES),
    members: z.array(z.string().trim().pipe(text(300))).min(1).max(MAX_MEMBERS),
    threshold: z.number().int().min(1).max(10_000).nullable().default(null),
    excluded: z.boolean().default(false),
  })
  .superRefine((group, ctx) => {
    if (!group.excluded && group.threshold === null) {
      ctx.addIssue({ code: 'custom', path: ['threshold'], message: 'Set a threshold or exclude the group' });
    }
    group.members.forEach((member, i) => {
      if (member.split('*').length - 1 > MAX_WILDCARDS) {
        ctx.addIssue({ code: 'custom', path: ['members', i], message: `At most ${MAX_WILDCARDS} * in one member` });
      }
    });
    if (group.entityType !== 'ip') return;
    group.members.forEach((member, i) => {
      if (!member.includes('*') && !parseRange(member)) {
        ctx.addIssue({ code: 'custom', path: ['members', i], message: 'Not an IP address, range or pattern' });
      }
    });
  });

type Role = 'owner' | 'admin' | 'member';

/** Child of siemRoutes: every request is authenticated. */
export async function riskRoutes(fastify: FastifyInstance): Promise<void> {
  /** Sends 403 and returns null when the caller is not a member, or not one of `needs`. */
  async function roleOf(
    request: FastifyRequest,
    reply: FastifyReply,
    organizationId: string,
    needs: Role[] = ['owner', 'admin', 'member']
  ): Promise<Role | null> {
    const role = (await organizationsService.getMemberRole(organizationId, request.user!.id)) as Role | null;
    if (role && needs.includes(role)) return role;
    await reply.status(403).send({
      error: !role
        ? 'You are not a member of this organization'
        : `Only organization ${needs.join(' and ')}s can do this`,
    });
    return null;
  }

  const audit = (
    request: FastifyRequest,
    organizationId: string,
    action: AuditAction,
    target: { type: string; id: string },
    metadata?: Record<string, unknown>
  ) =>
    auditLogService.record({
      action,
      target,
      organizationId,
      actor: { type: 'user', id: request.user!.id, label: request.user!.email },
      metadata,
    });

  /** Why the organization cannot hold this group too, or null. `replacing` is the group being edited. */
  async function overLimit(organizationId: string, members: string[], replacing?: string): Promise<string | null> {
    const others = (await listGroups(organizationId)).filter((g) => g.id !== replacing);
    if (!replacing && others.length >= MAX_GROUPS) return `At most ${MAX_GROUPS} groups`;
    const used = others.reduce((sum, g) => sum + patterns(g.members), 0);
    return patterns(members) > 0 && used + patterns(members) > MAX_PATTERNS
      ? `At most ${MAX_PATTERNS} members with * over all groups`
      : null;
  }

  async function ownsProject(organizationId: string, projectId: string): Promise<boolean> {
    const found = await db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return found !== undefined;
  }

  const mayEvaluatePeople = (role: Role) => role !== 'member';

  const settingsReply = (settings: RiskSettings, role: Role) => ({
    entitiesEnabled: settings.entitiesSince !== null,
    // Only what was recorded from this moment on counts.
    entitiesCountingFrom: settings.entitiesSince?.toISOString() ?? null,
    usersEnabled: settings.usersSince !== null,
    usersCountingFrom: settings.usersSince?.toISOString() ?? null,
    canChangeEntities: role !== 'member',
    canChangeUsers: role === 'owner',
    canSeeUsers: mayEvaluatePeople(role),
  });

  fastify.get('/api/v1/siem/risk/settings', READ, async (request, reply) => {
    const { organizationId } = orgSchema.parse(request.query);
    const role = await roleOf(request, reply, organizationId);
    if (!role) return reply;
    return reply.send(settingsReply(await loadRiskSettings(db, organizationId), role));
  });

  fastify.put('/api/v1/siem/risk/settings', WRITE, async (request, reply) => {
    const body = settingsSchema.parse(request.body);
    const needs: Role[] = body.usersEnabled === undefined ? ['owner', 'admin'] : ['owner'];
    const role = await roleOf(request, reply, body.organizationId, needs);
    if (!role) return reply;
    const { before, after } = await saveRiskSettings(
      body.organizationId,
      { entities: body.entitiesEnabled, users: body.usersEnabled },
      request.user!.id
    );
    forgetEntities(body.organizationId);
    const target = { type: 'organization', id: body.organizationId };
    if (!before.entitiesSince !== !after.entitiesSince) {
      await audit(request, body.organizationId, after.entitiesSince ? 'risk.enabled' : 'risk.disabled', target);
    }
    if (!before.usersSince !== !after.usersSince) {
      await audit(request, body.organizationId, after.usersSince ? 'risk.users_enabled' : 'risk.users_disabled', target);
    }
    return reply.send(settingsReply(after, role));
  });

  fastify.get('/api/v1/siem/risk/entities', COSTLY, async (request, reply) => {
    const query = listSchema.parse(request.query);
    const role = await roleOf(request, reply, query.organizationId);
    if (!role) return reply;
    const types: EntityType[] = (query.type?.length ? query.type : [...TYPES]).filter(
      (type) => type !== 'user' || mayEvaluatePeople(role)
    );
    const list = await listEntities({
      organizationId: query.organizationId,
      projectIds: query.projectId?.length ? query.projectId : undefined,
      types,
      search: query.search,
      includeExcluded: query.includeExcluded === 'true',
      limit: query.limit,
      offset: query.offset,
    });
    if (mayEvaluatePeople(role)) return reply.send(list);
    return reply.send({ ...list, entities: await withoutPersonIncidents(query.organizationId, list.entities) });
  });

  fastify.get('/api/v1/siem/risk/entity', COSTLY, async (request, reply) => {
    const query = detailSchema.parse(request.query);
    const role = await roleOf(
      request,
      reply,
      query.organizationId,
      query.type === 'user' ? ['owner', 'admin'] : undefined
    );
    if (!role) return reply;
    const settings = await loadRiskSettings(db, query.organizationId);
    const entity = await entityDetail({
      organizationId: query.organizationId,
      projectId: query.projectId ?? null,
      entity: { type: query.type, value: query.value },
      limit: query.limit,
      settings,
    });
    if (!entity) return reply.status(404).send({ error: 'The risk score is off for this type of entity' });
    return reply.send({ entity: mayEvaluatePeople(role) ? entity : await entityForMembers(query.organizationId, entity) });
  });

  fastify.post('/api/v1/siem/risk/reset', WRITE, async (request, reply) => {
    const body = resetSchema.parse(request.body);
    if (!(await roleOf(request, reply, body.organizationId, ['owner', 'admin']))) return reply;
    if (body.projectId && !(await ownsProject(body.organizationId, body.projectId))) {
      return reply.status(404).send({ error: 'Project not found' });
    }
    if (!scoredSince(await loadRiskSettings(db, body.organizationId), body.type)) {
      return reply.status(404).send({ error: 'The risk score is off for this type of entity' });
    }
    await resetEntity({
      organizationId: body.organizationId,
      projectId: body.projectId ?? null,
      entity: { type: body.type, value: body.value },
      reason: body.reason,
      userId: request.user!.id,
    });
    forgetEntities(body.organizationId);
    // The name of a user stays out of the activity log: it is deleted with the score.
    await audit(
      request,
      body.organizationId,
      'risk.reset',
      { type: 'risk_entity', id: body.type === 'user' ? 'user' : body.value.slice(0, 200) },
      { entityType: body.type }
    );
    return reply.send({ success: true });
  });

  fastify.get('/api/v1/siem/risk/groups', READ, async (request, reply) => {
    const { organizationId } = orgSchema.parse(request.query);
    const role = await roleOf(request, reply, organizationId);
    if (!role) return reply;
    const groups = await listGroups(organizationId);
    return reply.send({ groups: groups.filter((g) => g.entityType !== 'user' || mayEvaluatePeople(role)) });
  });

  fastify.post('/api/v1/siem/risk/groups', WRITE, async (request, reply) => {
    const { organizationId, ...input } = groupSchema.parse(request.body);
    if (!(await roleOf(request, reply, organizationId, ['owner', 'admin']))) return reply;
    const full = await overLimit(organizationId, input.members);
    if (full) return reply.status(400).send({ error: full });
    const group = await createGroup(organizationId, input, request.user!.id);
    forgetEntities(organizationId);
    await audit(request, organizationId, 'risk.group_created', { type: 'entity_group', id: group.id });
    return reply.status(201).send({ group });
  });

  fastify.put('/api/v1/siem/risk/groups/:id', WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, ...input } = groupSchema.parse(request.body);
    if (!(await roleOf(request, reply, organizationId, ['owner', 'admin']))) return reply;
    const full = await overLimit(organizationId, input.members, id);
    if (full) return reply.status(400).send({ error: full });
    const group = await updateGroup(organizationId, id, input);
    if (!group) return reply.status(404).send({ error: 'Group not found' });
    forgetEntities(organizationId);
    await audit(request, organizationId, 'risk.group_updated', { type: 'entity_group', id });
    return reply.send({ group });
  });

  fastify.delete('/api/v1/siem/risk/groups/:id', WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await roleOf(request, reply, organizationId, ['owner', 'admin']))) return reply;
    if (!(await deleteGroup(organizationId, id))) return reply.status(404).send({ error: 'Group not found' });
    forgetEntities(organizationId);
    await audit(request, organizationId, 'risk.group_deleted', { type: 'entity_group', id });
    return reply.send({ success: true });
  });
}
