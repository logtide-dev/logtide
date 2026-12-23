// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

// What LogTide's own frontend sends about itself holds origin and path only:
// no query string, no fragment, and no invitation token in a path.
// The real hooks and the real SDK; only the network is replaced.

const SECRET = 'S3cretT0ken';

vi.mock('$env/dynamic/public', () => ({
  env: { PUBLIC_LOGTIDE_DSN: 'http://key@telemetry.test', LOGTIDE_DSN: 'http://key@telemetry.test', PUBLIC_NODE_ENV: 'test' },
}));
vi.mock('@sveltejs/kit/hooks', () => ({
  sequence:
    (...handles: any[]) =>
    ({ event, resolve }: any) => {
      const run = (i: number, e: any): any =>
        i === handles.length ? resolve(e) : handles[i]({ event: e, resolve: (next: any) => run(i + 1, next) });
      return run(0, event);
    },
}));

const sent: string[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (input: any, init?: any) => {
    if (String(input).startsWith('http://telemetry.test')) sent.push(String(init?.body));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('frontend telemetry', () => {
  it('sends no token from the browser', async () => {
    window.history.replaceState(null, '', `/invite/${SECRET}?token=${SECRET}#access_token=${SECRET}`);
    Object.defineProperty(document, 'referrer', {
      configurable: true,
      value: `http://localhost:3000/auth/reset-password?token=${SECRET}`,
    });
    await import('./hooks.client');
    const { hub } = await import('@logtide/core');

    await fetch(`/api/v1/invitations/token/${SECRET}?token=${SECRET}`);
    hub.captureError(new Error(`could not load /verify-email?token=${SECRET}`), {
      'http.url': `http://localhost:3000/auth/callback?token=${SECRET}`,
    });
    const link = document.createElement('a');
    link.textContent = `http://localhost:3000/invite/${SECRET}`;
    document.body.append(link);
    link.click();
    hub.captureLog('info', 'after the click');
    await hub.flush();

    const all = sent.join('\n');
    expect(all).toContain('/invite/[redacted]');
    expect(all).toContain('after the click');
    expect(all).not.toContain(SECRET);
  });

  it('sends no token from the server', async () => {
    sent.length = 0;
    const { hub } = await import('@logtide/core');
    await hub.close();
    const { handle, handleError } = await import('./hooks.server');

    for (const path of [`/auth/callback?token=${SECRET}`, `/invite/${SECRET}?from=${SECRET}`]) {
      const url = new URL(`http://app.test${path}`);
      const event: any = { url, request: new Request(url), locals: {}, route: { id: '/invite/[token]' } };
      await handle!({ event, resolve: async () => new Response('ok', { status: 404 }) });
      await handleError!({ error: new Error('boom'), event, status: 500, message: 'boom' } as any);
    }
    await hub.flush();

    const all = sent.join('\n');
    expect(all).toContain('/auth/callback');
    expect(all).toContain('/invite/[redacted]');
    expect(all).not.toContain(SECRET);
  });
});
