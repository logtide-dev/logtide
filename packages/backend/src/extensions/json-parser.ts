import type { FastifyInstance } from 'fastify';

const JSON_TYPE = 'application/json';

/**
 * The core puts its own JSON parser on the root, and Fastify lets nobody
 * replace a parser that is not its default one. In `scope` and the scopes under
 * it, adding a JSON parser replaces the inherited one; adding a second one in
 * the same scope is still an error.
 */
export function allowOwnJsonParser(scope: FastifyInstance): void {
  const add = scope.addContentTypeParser;
  const replaced = new WeakSet<FastifyInstance>();
  scope.addContentTypeParser = function (this: FastifyInstance, ...args: any[]) {
    const types: unknown[] = [args[0]].flat();
    if (!replaced.has(this) && types.includes(JSON_TYPE)) {
      this.removeContentTypeParser(JSON_TYPE);
      replaced.add(this);
    }
    return (add as any).apply(this, args);
  } as FastifyInstance['addContentTypeParser'];
}
