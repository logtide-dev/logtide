import type { FastifyReply } from 'fastify';
import { QueryTimeoutError } from '@logtide/reservoir';

/** Body of the 504 every trace and span analytics route answers on a query timeout. */
export const QUERY_TIMEOUT_MESSAGE = 'This query took too long. Narrow the time range or remove the group-by.';

/**
 * Turns the two errors a bad or heavy query raises into responses: RangeError
 * is a 400 with its message, QueryTimeoutError a 504 with the fixed message.
 * Returns true when it answered; anything else (CapabilityError included) is
 * left to the caller to rethrow.
 */
export function sendQueryError(reply: FastifyReply, err: unknown): boolean {
  if (err instanceof RangeError) {
    reply.code(400).send({ error: err.message });
    return true;
  }
  if (err instanceof QueryTimeoutError) {
    reply.code(504).send({ error: QUERY_TIMEOUT_MESSAGE });
    return true;
  }
  return false;
}
