import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sigmaAPI, SigmaApiError } from './sigma';
import { sigmaTestingAPI } from './sigma-testing';

const ORG = '11111111-1111-4111-8111-111111111111';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Read from the backend, so that a new route fails here until something calls it. */
const source = readFileSync(
  resolve(process.cwd(), '../backend/src/modules/sigma/rule-testing-routes.ts'),
  'utf8',
);
const routes = [...source.matchAll(/fastify\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)].map(
  ([, method, path]) => ({
    name: `${method.toUpperCase()} ${path}`,
    pattern: new RegExp(`^${method.toUpperCase()} ${path.replace(/:[A-Za-z]+/g, '[^/]+')}$`),
  }),
);

describe('rule testing API', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => json(200, {}));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const callAll = async () => {
    await sigmaAPI.previewRule('r1', { organizationId: ORG, range: '30d' });
    await sigmaTestingAPI.previewUnsaved(ORG, { yaml: 'y', range: '30d' });
    await sigmaTestingAPI.trySamples(ORG, 'y', [{ log: 'x' }]);
    await sigmaTestingAPI.listSamples('r1', ORG);
    await sigmaTestingAPI.addSample('r1', ORG, { log: 'x', shouldMatch: true });
    await sigmaTestingAPI.runSamples('r1', ORG);
    await sigmaTestingAPI.updateSample('r1', 's1', ORG, { shouldMatch: false });
    await sigmaTestingAPI.deleteSample('r1', 's1', ORG);
    await sigmaTestingAPI.testSummary('r1', ORG);
    await sigmaTestingAPI.testSummaries(ORG, ['r1']);
    await sigmaTestingAPI.listVersions('r1', ORG);
    await sigmaTestingAPI.getVersion('r1', 2, ORG);
    await sigmaTestingAPI.restoreVersion('r1', 2, ORG);
    return fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
  };

  it('calls every route the server has, and no route it does not have', async () => {
    const calls = await callAll();
    expect(routes.length).toBeGreaterThanOrEqual(13);
    expect(routes.filter((r) => !calls.some((c) => r.pattern.test(c))).map((r) => r.name)).toEqual([]);
    expect(calls.filter((c) => !routes.some((r) => r.pattern.test(c)))).toEqual([]);
  });

  it('names the organization in every request', async () => {
    await callAll();
    for (const [url, init] of fetchMock.mock.calls) {
      const named = init?.body
        ? JSON.parse(init.body).organizationId
        : new URL(String(url)).searchParams.get('organizationId');
      expect(named).toBe(ORG);
    }
  });

  it('keeps the status and says why a text is refused', async () => {
    fetchMock.mockResolvedValueOnce(json(400, { error: 'Invalid rule', errors: ['Missing detection'] }));
    const bad = await sigmaTestingAPI.previewUnsaved(ORG, { yaml: 'y', range: '24h' }).catch((e) => e);
    expect(bad).toBeInstanceOf(SigmaApiError);
    expect(bad.message).toBe('Invalid rule: Missing detection');
    expect(bad.status).toBe(400);
  });

  it('a delete answers with nothing', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(sigmaTestingAPI.deleteSample('r1', 's1', ORG)).resolves.toBeUndefined();
  });
});
