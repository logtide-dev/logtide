import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logPipelineAPI } from './log-pipeline';

const fetchMock = vi.fn();
const ok = (body: unknown) =>
  Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);

describe('logPipelineAPI', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('importYaml sends the chosen project in the body', async () => {
    fetchMock.mockReturnValue(ok({ pipeline: { id: 'p' } }));
    await logPipelineAPI.importYaml('org1', 'proj1', 'name: x\nsteps: []');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/import-yaml?organizationId=org1');
    expect(JSON.parse(init.body)).toEqual({ yaml: 'name: x\nsteps: []', projectId: 'proj1' });
  });

  it('importYaml sends a null project for org scope', async () => {
    fetchMock.mockReturnValue(ok({ pipeline: { id: 'p' } }));
    await logPipelineAPI.importYaml('org1', null, 'y');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).projectId).toBeNull();
  });

  it('getStorageEngine reads the engine from the list response', async () => {
    fetchMock.mockReturnValue(ok({ pipelines: [], storageEngine: 'clickhouse' }));
    expect(await logPipelineAPI.getStorageEngine('org1')).toBe('clickhouse');
  });
});
