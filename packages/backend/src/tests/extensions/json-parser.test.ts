// An extension scope may put its own JSON parser in place of the one it inherits. No database.
import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { allowOwnJsonParser } from '../../extensions/json-parser.js';

const raw = (app: FastifyInstance) =>
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
const echo = async (request: any) => ({ raw: Buffer.isBuffer(request.body) });

describe('allowOwnJsonParser', () => {
  it('replaces the inherited parser for that scope only, once', async () => {
    const app = Fastify();
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser('application/json', { parseAs: 'string' }, (_r, body, done) => done(null, JSON.parse(body as string)));
    app.post('/core', echo);
    await app.register(async (scope) => {
      allowOwnJsonParser(scope);
      await scope.register(async (plugin) => {
        await plugin.register(async (hook) => {
          raw(hook);
          expect(() => raw(hook)).toThrow();
          hook.post('/hook', echo);
        });
        plugin.post('/plain', echo);
      });
    });

    const send = (url: string) => app.inject({ method: 'POST', url, payload: { a: 1 } }).then((r) => r.json());
    expect(await send('/hook')).toEqual({ raw: true });
    expect(await send('/plain')).toEqual({ raw: false });
    expect(await send('/core')).toEqual({ raw: false });
    await app.close();
  });
});
