import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  parseSavedStateForKind,
  savedSearchCreateSchema,
  savedSearchKindSchema,
  savedSearchUpdateSchema,
} from '@logtide/shared';
import type { OrgRole, SavedSearchKind, SavedSearchState, TraceViewState } from '@logtide/shared';
import { authenticate } from '../auth/middleware.js';
import { auditLogService } from '../audit-log/service.js';
import { CapabilityError } from '../../capabilities/errors.js';
import { assertSavedStateForKind, createSavedSearchChecked, SavedSearchStateError } from './commands.js';
import {
  SavedSearchForbiddenError,
  SavedSearchNotFoundError,
  savedSearchesService,
} from './service.js';

// Saved log searches. Session auth only: API keys are project-scoped machine
// credentials and get 401 from `authenticate`.

const uuidSchema = z.string().guid();

const isUuid = (value: unknown): value is string => uuidSchema.safeParse(value).success;

type MemberCheck = { ok: true; role: OrgRole } | { ok: false };

/** 400 without an organizationId, 403 when the caller is not a member. */
async function requireMember(
  reply: FastifyReply,
  userId: string,
  organizationId: unknown,
): Promise<MemberCheck> {
  if (organizationId === undefined || organizationId === null || organizationId === '') {
    reply.status(400).send({ error: 'organizationId required' });
    return { ok: false };
  }
  const role = isUuid(organizationId) ? await savedSearchesService.getMemberRole(organizationId, userId) : null;
  if (!role) {
    reply.status(403).send({ error: 'Forbidden' });
    return { ok: false };
  }
  return { ok: true, role };
}

/** Runs the shared state check and answers 400 when it fails. */
async function checkState(
  reply: FastifyReply,
  kind: SavedSearchKind,
  organizationId: string,
  state: SavedSearchState | TraceViewState,
): Promise<boolean> {
  try {
    await assertSavedStateForKind(kind, organizationId, state);
  } catch (err) {
    if (err instanceof SavedSearchStateError) {
      sendStateError(reply, err);
      return false;
    }
    throw err;
  }
  return true;
}

function sendStateError(reply: FastifyReply, err: SavedSearchStateError): void {
  reply.status(400).send(err.position !== undefined ? { error: err.message, position: err.position } : { error: err.message });
}

function sendKnownError(reply: FastifyReply, err: unknown): boolean {
  if (err instanceof SavedSearchStateError) {
    sendStateError(reply, err);
    return true;
  }
  if (err instanceof SavedSearchNotFoundError) {
    reply.status(404).send({ error: err.message });
    return true;
  }
  if (err instanceof SavedSearchForbiddenError) {
    reply.status(403).send({ error: err.message });
    return true;
  }
  if (err instanceof z.ZodError) {
    reply.status(400).send({ error: 'Validation error', details: err.issues });
    return true;
  }
  return false;
}

export async function savedSearchesRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('onRequest', authenticate);

  // List: own private searches plus every organization one.
  fastify.get('/', async (request: any, reply) => {
    const { organizationId, kind: rawKind } = (request.query ?? {}) as { organizationId?: string; kind?: unknown };
    const member = await requireMember(reply, request.user.id, organizationId);
    if (!member.ok) return reply;
    const kind = savedSearchKindSchema.safeParse(rawKind ?? 'logs');
    if (!kind.success) return reply.status(400).send({ error: 'kind must be logs or traces' });

    const savedSearches = await savedSearchesService.list(
      organizationId as string,
      request.user.id,
      member.role,
      kind.data,
    );
    return reply.send({ savedSearches });
  });

  // Create
  fastify.post('/', async (request: any, reply) => {
    try {
      const raw = (request.body ?? {}) as { organizationId?: unknown };
      if (raw.organizationId === undefined || raw.organizationId === null || raw.organizationId === '') {
        return reply.status(400).send({ error: 'organizationId required' });
      }
      const body = savedSearchCreateSchema.parse(request.body);
      const member = await requireMember(reply, request.user.id, body.organizationId);
      if (!member.ok) return reply;
      const savedSearch = await createSavedSearchChecked({
        organizationId: body.organizationId,
        userId: request.user.id,
        name: body.name,
        visibility: body.visibility,
        kind: body.kind,
        state: body.state,
      });

      await auditLogService.record({
        action: 'search.created',
        target: { type: 'saved_search', id: savedSearch.id },
        organizationId: body.organizationId,
        metadata: { name: savedSearch.name, visibility: savedSearch.visibility, kind: savedSearch.kind },
      });

      return reply.status(201).send({ savedSearch });
    } catch (err) {
      if (err instanceof CapabilityError) throw err;
      if (sendKnownError(reply, err)) return reply;
      throw err;
    }
  });

  // Update: name, visibility and/or state (replaced as a whole).
  fastify.patch('/:id', async (request: any, reply) => {
    try {
      const { organizationId } = (request.query ?? {}) as { organizationId?: string };
      const member = await requireMember(reply, request.user.id, organizationId);
      if (!member.ok) return reply;
      const orgId = organizationId as string;
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw new SavedSearchNotFoundError();

      const patch = savedSearchUpdateSchema.parse(request.body);
      if (patch.state !== undefined) {
        // The state must fit the kind stored on the row; a row the caller cannot see is a 404.
        const kind = await savedSearchesService.findKind(id, orgId, request.user.id);
        if (!kind) throw new SavedSearchNotFoundError();
        const state = parseSavedStateForKind(kind, patch.state);
        if (!(await checkState(reply, kind, orgId, state))) return reply;
      }

      const savedSearch = await savedSearchesService.update(id, orgId, request.user.id, member.role, patch);

      await auditLogService.record({
        action: 'search.updated',
        target: { type: 'saved_search', id: savedSearch.id },
        organizationId: orgId,
        metadata: { name: savedSearch.name, visibility: savedSearch.visibility, kind: savedSearch.kind },
      });

      return reply.send({ savedSearch });
    } catch (err) {
      if (sendKnownError(reply, err)) return reply;
      throw err;
    }
  });

  // Delete
  fastify.delete('/:id', async (request: any, reply) => {
    try {
      const { organizationId } = (request.query ?? {}) as { organizationId?: string };
      const member = await requireMember(reply, request.user.id, organizationId);
      if (!member.ok) return reply;
      const orgId = organizationId as string;
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw new SavedSearchNotFoundError();

      const deleted = await savedSearchesService.delete(id, orgId, request.user.id, member.role);

      await auditLogService.record({
        action: 'search.deleted',
        target: { type: 'saved_search', id: deleted.id },
        organizationId: orgId,
        metadata: { name: deleted.name, visibility: deleted.visibility, kind: deleted.kind },
      });

      return reply.status(204).send();
    } catch (err) {
      if (sendKnownError(reply, err)) return reply;
      throw err;
    }
  });
}
