import { describe, it, expect } from 'vitest';
import { MAX_SCOPE_PROJECTS } from '../../../modules/auth/scope-limits.js';
import { MAX_SCOPE_PROJECTS as REEXPORTED } from '../../../modules/auth/org-project-scope.js';
import { resolveScopeProjects } from '../../../modules/traces/list-params.js';

function fakeReply() {
  const reply: any = { statusCode: 0, body: undefined };
  reply.code = (c: number) => { reply.statusCode = c; return reply; };
  reply.send = (b: unknown) => { reply.body = b; return reply; };
  return reply;
}

describe('MAX_SCOPE_PROJECTS', () => {
  it('is one constant shared by both resolvers', () => {
    expect(REEXPORTED).toBe(MAX_SCOPE_PROJECTS);
  });
});

describe('resolveScopeProjects cap', () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);

  it('400 above the maximum, before any database access', async () => {
    const reply = fakeReply();
    const out = await resolveScopeProjects({ query: {} } as any, reply, ids(MAX_SCOPE_PROJECTS + 1).join(','));
    expect(out).toBeNull();
    expect(reply.statusCode).toBe(400);
  });

  it('accepts exactly the maximum (api key path, no database)', async () => {
    const reply = fakeReply();
    const list = ids(MAX_SCOPE_PROJECTS);
    const out = await resolveScopeProjects({ query: {} } as any, reply, list.join(','));
    expect(reply.statusCode).toBe(0);
    expect(out).toEqual(list);
  });
});
