import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { OrgRole } from '@logtide/shared';
import { authenticate } from '../modules/auth/middleware.js';
import { OrganizationsService } from '../modules/organizations/service.js';
import { db } from '../database/index.js';
import { registerLoginGuard } from './login-guard.js';
import { registerLoginListener } from './login-listeners.js';
import type { ExtensionAuth } from './types.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `api.auth.requireOrgRole` on extension routes. */
    extOrg?: { id: string; role: OrgRole };
    /** Set by `api.auth.requireInstanceAdmin` on extension routes. */
    extAdmin?: { userId: string; email: string };
  }
}

const organizationsService = new OrganizationsService();

// Any value matching this shape is accepted by Postgres' uuid type, so a
// passing orgId can never turn into a cast error (500) downstream.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const requireSession: preHandlerHookHandler = authenticate;

function orgRoleCheck(roles: readonly OrgRole[]): preHandlerHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const orgId = (request.params as Record<string, unknown> | undefined)?.orgId;
    if (typeof orgId !== 'string' || !UUID_RE.test(orgId)) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (!request.user) {
      return reply.status(401).send({ error: 'Not authenticated' });
    }

    const role = await organizationsService.getMemberRole(orgId, request.user.id);
    if (!role) {
      return reply.status(404).send({ error: 'not_found' });
    }
    if (!roles.includes(role)) {
      return reply.status(403).send({ error: 'forbidden' });
    }
    request.extOrg = { id: orgId, role };
  };
}

// Re-read on every request (no cache): a revoked or disabled admin is
// refused on the next request of a still-valid session.
const instanceAdminCheck: preHandlerHookHandler = async (request, reply) => {
  if (!request.user) {
    return reply.status(401).send({ error: 'Not authenticated' });
  }
  const row = await db
    .selectFrom('users')
    .select(['is_admin', 'disabled', 'email'])
    .where('id', '=', request.user.id)
    .executeTakeFirst();
  if (!row?.is_admin || row.disabled) {
    return reply.status(403).send({ error: 'forbidden' });
  }
  request.extAdmin = { userId: request.user.id, email: row.email };
};

/** Per extension, so onLogin knows its name and the register() window. */
export function createExtensionAuth(name: string, state: { readonly registering: boolean }): ExtensionAuth {
  return {
    requireSession,
    requireInstanceAdmin: [requireSession, instanceAdminCheck],
    requireOrgRole(roles) {
      return [requireSession, orgRoleCheck([...roles])];
    },
    onLogin(guard) {
      if (!state.registering) {
        throw new Error('[Extensions] auth.onLogin() must be called inside register()');
      }
      registerLoginGuard(name, guard);
    },
    onLoginSucceeded(listener) {
      if (!state.registering) {
        throw new Error('[Extensions] auth.onLoginSucceeded() must be called inside register()');
      }
      registerLoginListener(name, listener);
    },
  };
}
