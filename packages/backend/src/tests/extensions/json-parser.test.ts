// An extension scope may put its own JSON parser in place of the one it inherits. No database.
import { describe, it, expect } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { allowOwnParsers } from '../../extensions/json-parser.js';

const raw = (app: FastifyInstance) =>
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
const echo = async (request: any) => ({ raw: Buffer.isBuffer(request.body) });

describe('allowOwnParsers', () => {
  it('replaces the inherited parser for that scope only, once', async () => {
    const app = Fastify();
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser('application/json', { parseAs: 'string' }, (_r, body, done) => done(null, JSON.parse(body as string)));
    app.post('/core', echo);
    await app.register(async (scope) => {
      allowOwnParsers(scope);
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

  it('does the same for text, apart from JSON', async () => {
    const app = Fastify();
    app.removeContentTypeParser('text/plain');
    app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_r, body, done) => done(null, body));
    app.post('/core', echo);
    await app.register(async (scope) => {
      allowOwnParsers(scope);
      await scope.register(async (hook) => {
        raw(hook);
        hook.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (_r, body, done) => done(null, body));
        hook.post('/hook', echo);
      });
    });
    const send = (url: string) =>
      app.inject({ method: 'POST', url, payload: 'a', headers: { 'content-type': 'text/plain' } }).then((r) => r.json());
    expect(await send('/hook')).toEqual({ raw: true });
    expect(await send('/core')).toEqual({ raw: false });
    await app.close();
  });
});
