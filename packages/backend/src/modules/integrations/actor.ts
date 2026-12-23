import type { FastifyRequest } from 'fastify';
import { context } from '@logtide/shared/context';

/**
 * The request context is set before the session is checked, so it still says
 * `system`: put the signed in person in it, for the audit log.
 */
export function asSignedInUser<T>(request: FastifyRequest, work: () => Promise<T>): Promise<T> {
  const user = request.user;
  if (!user || !context.currentOrNull()) return work();
  return context.with({ actor: { type: 'user', id: user.id, email: user.email } }, work);
}
