import type { FastifyInstance } from 'fastify';

const OWN_TYPES = ['application/json', 'text/plain'];

/**
 * The core puts its own JSON and text parsers on the root, and Fastify lets
 * nobody replace a parser that is not its default one. In `scope` and the scopes
 * under it, adding one of these replaces the inherited one; adding a second one
 * in the same scope is still an error.
 */
export function allowOwnParsers(scope: FastifyInstance): void {
  const add = scope.addContentTypeParser;
  const replaced = new WeakMap<FastifyInstance, Set<string>>();
  scope.addContentTypeParser = function (this: FastifyInstance, ...args: any[]) {
    const types: unknown[] = [args[0]].flat();
    const done = replaced.get(this) ?? new Set();
    replaced.set(this, done);
    for (const type of OWN_TYPES) {
      if (done.has(type) || !types.includes(type)) continue;
      this.removeContentTypeParser(type);
      done.add(type);
    }
    return (add as any).apply(this, args);
  } as FastifyInstance['addContentTypeParser'];
}
