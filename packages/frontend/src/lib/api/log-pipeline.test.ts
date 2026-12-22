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

  const fail = (body: unknown, status = 400) =>
    Promise.resolve({ ok: false, status, json: () => Promise.resolve(body) } as Response);
  const invalid = (issue: Record<string, unknown>) => ({ error: 'Validation error', details: [issue] });

  it('preview returns the body of the response', async () => {
    const body = { steps: [], merged: { a: 1 } };
    fetchMock.mockReturnValue(ok(body));
    expect(await logPipelineAPI.preview('org1', [], 'x')).toEqual(body);
  });

  it('previewRows posts the project, the steps and the limit', async () => {
    fetchMock.mockReturnValue(ok({ rows: [], steps: [] }));
    const steps = [{ type: 'parser' as const, parser: 'nginx' as const }];
    expect(await logPipelineAPI.previewRows('org1', 'proj1', steps, 10)).toEqual({ rows: [], steps: [] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/log-pipelines/preview-rows?organizationId=org1');
    expect(JSON.parse(init.body)).toEqual({ projectId: 'proj1', steps, limit: 10 });
  });

  it('names the step of a validation error', async () => {
    fetchMock.mockReturnValue(
      fail(invalid({ code: 'too_small', path: ['steps', 1, 'pattern'], message: 'Too small: expected string to have >=1 characters' }))
    );
    await expect(logPipelineAPI.update('p', 'org1', {})).rejects.toThrow('Step 2: pattern is required');
    await expect(logPipelineAPI.previewRows('org1', 'proj1', [], 20)).rejects.toThrow('Step 2: pattern is required');
  });

  it('keeps the message of other validation errors of a step', async () => {
    fetchMock.mockReturnValue(
      fail(invalid({ code: 'too_big', path: ['steps', 0, 'hit', 'hostField'], message: 'Too long' }))
    );
    await expect(logPipelineAPI.create('org1', { name: 'x', steps: [] })).rejects.toThrow('Step 1: hit.hostField: Too long');
  });

  it('says so when the preview is run too often', async () => {
    fetchMock.mockReturnValue(fail({ statusCode: 429, error: 'Rate limit exceeded, retry in 1 minute' }, 429));
    await expect(logPipelineAPI.previewRows('org1', 'proj1', [], 20)).rejects.toThrow(
      'Too many runs. Wait a minute and try again.'
    );
  });

  it('list gives the pipelines and the logs no pipeline could be read for', async () => {
    fetchMock.mockReturnValue(ok({ pipelines: [], unreadableLogs24h: 3 }));
    expect(await logPipelineAPI.list('org1')).toEqual({ pipelines: [], unreadableLogs24h: 3 });
  });

  it('parseYaml posts the text and returns what it holds', async () => {
    fetchMock.mockReturnValue(ok({ steps: [] }));
    expect(await logPipelineAPI.parseYaml('org1', 'steps: []')).toEqual({ steps: [] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/log-pipelines/parse-yaml?organizationId=org1');
    expect(JSON.parse(init.body)).toEqual({ yaml: 'steps: []' });
  });
});
