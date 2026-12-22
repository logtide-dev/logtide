import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';

vi.mock('../../../config/index.js', () => ({
  config: { MONITOR_ALLOW_PRIVATE_TARGETS: true, WEBHOOK_REQUEST_TIMEOUT_MS: 5000 },
}));

// The body shapes of chat services are not at stake here.
vi.mock('../../../modules/webhooks/formatters/index.js', () => ({
  formatOutbound: (_url: string, body: unknown) => body,
}));

// Only single attempts here: no queue and no delivery log.
vi.mock('../../../queue/connection.js', () => ({ createQueue: () => ({ add: vi.fn() }) }));
vi.mock('../../../modules/webhooks/service.js', () => ({ webhookDeliveryService: {} }));

import { deliverOnce } from '../../../modules/webhooks/dispatcher.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { verifySignature } from '../../../modules/webhooks/signing.js';
import { runHttpCheck } from '../../../modules/monitoring/checker.js';
import { startServer, redirectUrl, serveOrigins, type LocalServer } from '../../helpers/redirect-servers.js';

let a: LocalServer;
let b: LocalServer;

beforeAll(async () => {
  [a, b] = [await startServer(), await startServer()];
});
afterAll(async () => {
  await Promise.all([a.close(), b.close()]);
});
afterEach(() => {
  a.seen.length = 0;
  b.seen.length = 0;
  __setSafeFetchImpl(null);
});

const upgrade = (status: number) =>
  `http://127.0.0.1/r?status=${status}&to=${encodeURIComponent('https://127.0.0.1/hook')}`;

const send = (url: string) =>
  deliverOnce({
    url,
    body: { text: 'log excerpt' },
    organizationId: 'org-1',
    eventType: 'alert.triggered',
    signingSecret: 'signing-secret',
    headers: { Authorization: 'Bearer top-secret', 'X-Token': 'top-secret' },
  });

describe('webhook delivery and redirects', () => {
  it.each([301, 302, 307, 308])('fails for good and says why on a %i to another site', async (status) => {
    const result = await send(redirectUrl(a, status, `${b.origin}/hook`));

    expect(result).toMatchObject({ success: false, statusCode: status, retryable: false });
    expect(result.error).toContain(`redirect (HTTP ${status}) to another site, ${b.origin}`);
    expect(b.seen).toHaveLength(0);
  });

  it('follows a 303 elsewhere as a GET that carries nothing', async () => {
    const result = await send(redirectUrl(a, 303, `${b.origin}/done`));

    expect(result.success).toBe(true);
    expect(b.seen[0]).toMatchObject({ method: 'GET', body: '' });
    expect(JSON.stringify(b.seen[0].headers)).not.toContain('top-secret');
    expect(b.seen[0].headers['x-logtide-signature']).toBeUndefined();
  });

  it.each([301, 302, 307, 308])('still delivers after a %i within the site', async (status) => {
    const result = await send(redirectUrl(a, status, '/hook'));

    expect(result.success).toBe(true);
    expect(a.seen[1]).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer top-secret' } });
    expect(a.seen[1].body).toContain('log excerpt');
  });

  it.each([301, 302, 307, 308])('delivers, signed, after a %i to https on the same host', async (status) => {
    serveOrigins({ 'http://127.0.0.1': a, 'https://127.0.0.1': b });
    const result = await send(upgrade(status));

    expect(result.success).toBe(true);
    const got = b.seen[0];
    expect(got).toMatchObject({ method: 'POST', headers: { authorization: 'Bearer top-secret', 'x-token': 'top-secret' } });
    expect(got.body).toContain('log excerpt');
    const signature = String(got.headers['x-logtide-signature']).split('v1=')[1];
    expect(verifySignature('signing-secret', Number(got.headers['x-logtide-timestamp']), got.body, signature)).toBe(true);
  });

  it('says that a loop is a loop', async () => {
    let url = `${a.origin}/r?status=307&to=`;
    for (let i = 0; i < 6; i++) url = redirectUrl(a, 307, url);
    const result = await send(url);

    expect(result).toMatchObject({ success: false, retryable: false });
    expect(result.error).toContain('redirect');
    expect(result.error).not.toContain('private');
  });

  it('does not put a header that cannot be sent in the delivery log', async () => {
    const result = await deliverOnce({
      url: `${a.origin}/hook`,
      body: {},
      organizationId: 'org-1',
      eventType: 'alert.triggered',
      headers: { Authorization: 'Bearer hunter2\nsecond' },
    });

    expect(result).toMatchObject({ success: false, retryable: false });
    expect(result.error).toContain('"Authorization"');
    expect(result.error).not.toContain('hunter2');
  });

  it('does not put the password of an address in the delivery log', async () => {
    const result = await send(a.origin.replace('//', '//user:hunter2@'));

    expect(result).toMatchObject({ success: false, retryable: false });
    expect(result.error).toContain('Authorization header');
    expect(result.error).not.toContain('hunter2');
  });
});

describe('monitor checks and redirects', () => {
  const config = { headers: { 'X-Api-Key': 'top-secret' } };

  it('follows to another site without the headers', async () => {
    const result = await runHttpCheck(redirectUrl(a, 302, `${b.origin}/health`), 5, config, true);

    expect(result.status).toBe('up');
    expect(b.seen[0].headers['x-api-key']).toBeUndefined();
    expect(b.seen[0].headers['user-agent']).toBe('LogTide-Monitor/1.0');
  });

  it('keeps the headers on the way to https on the same host', async () => {
    serveOrigins({ 'http://127.0.0.1': a, 'https://127.0.0.1': b });
    const result = await runHttpCheck(upgrade(301), 5, config, true);

    expect(result.status).toBe('up');
    expect(b.seen[0].headers['x-api-key']).toBe('top-secret');
  });

  it('keeps a POST check a POST', async () => {
    await runHttpCheck(redirectUrl(a, 301, `${b.origin}/health`), 5, { method: 'POST' }, true);
    expect(b.seen[0].method).toBe('POST');
  });
});
