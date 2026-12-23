import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PipelineStep } from '../../../modules/log-pipeline/types.js';

const state = vi.hoisted(() => ({
  rules: [] as Array<Record<string, unknown>>,
  logs: [] as Array<Record<string, unknown>>,
  prepared: [] as Array<Record<string, any>>,
  queried: [] as Array<Record<string, any>>,
  recorded: [] as unknown[],
}));

// Reads only: an insert, an update or a delete would fail on this stand-in.
vi.mock('../../../database/index.js', () => {
  const query = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ['selectAll', 'select', 'where', 'orderBy']) q[m] = () => q;
    q.execute = async () => (table === 'pii_masking_rules' ? state.rules : []);
    q.executeTakeFirst = async () => ({ salt: 'salt' });
    return q;
  };
  return { db: { selectFrom: query } };
});
vi.mock('../../../database/reservoir.js', () => ({
  reservoir: {
    query: async (params: Record<string, unknown>) => {
      state.queried.push(params);
      return { logs: structuredClone(state.logs) };
    },
  },
}));
vi.mock('../../../modules/query/service.js', () => ({
  queryService: {
    prepare: async (params: Record<string, any>) => {
      state.prepared.push(params);
      return { filter: { ...params, forced: 'by a hook' } };
    },
  },
}));
vi.mock('../../../modules/metering/index.js', () => ({
  metering: { record: (event: unknown) => void state.recorded.push(event) },
}));
vi.mock('../../../modules/siem/geolite2-service.js', () => ({
  geoLite2Service: {
    lookup: (ip: string) =>
      ip === '81.2.69.160'
        ? { ip, country: 'United Kingdom', countryCode: 'GB', city: 'London', latitude: 51.5, longitude: -0.12 }
        : null,
  },
}));

import { previewRows } from '../../../modules/log-pipeline/preview-rows.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';

const stored = (id: string, message: string, metadata: Record<string, unknown> | null = null) => ({
  id,
  time: new Date('2026-12-01T10:00:00.000Z'),
  service: 'api',
  level: 'info',
  projectId: 'project',
  message,
  metadata,
});
const run = (steps: PipelineStep[], limit = 20) =>
  previewRows({ organizationId: 'org', projectId: 'project', steps, limit });
const grok = (pattern: string, source?: string): PipelineStep => ({ type: 'grok', pattern, ...(source ? { source } : {}) });
const useRules = (...rules: Array<Record<string, unknown>>) => {
  state.rules = rules.map((r) => ({ project_id: null, enabled: true, regex_pattern: null, field_names: [], ...r }));
  piiMaskingService.invalidateCache('org');
};

beforeEach(() => {
  state.logs = [];
  state.prepared = [];
  state.queried = [];
  state.recorded = [];
  useRules();
});

describe('previewRows', () => {
  it('reads the latest logs of the project through the query hooks', async () => {
    await run([grok('status %{INT:s:int}')], 7);
    expect(state.prepared).toHaveLength(1);
    expect(state.prepared[0].projectId).toBe('project');
    const window = state.prepared[0].to.getTime() - state.prepared[0].from.getTime();
    expect(window).toBe(30 * 24 * 60 * 60 * 1000);
    expect(state.queried[0]).toMatchObject({ projectId: 'project', forced: 'by a hook', limit: 7, sortOrder: 'desc' });
  });

  it('gives no rows for a project without logs', async () => {
    expect(await run([grok('status %{INT:s:int}')])).toEqual({
      rows: [],
      steps: [{ stepIndex: 0, type: 'grok', matchedRows: 0 }],
    });
  });

  it('lists added and changed fields, and leaves out the equal ones', async () => {
    state.logs = [stored('a', 'status 200', { http_status: 'old', same: 5 }), stored('b', 'nothing')];
    const result = await run([grok('status %{INT:http_status:int}'), grok('status %{INT:same:int}')]);
    expect(result.rows).toEqual([
      {
        id: 'a',
        time: '2026-12-01T10:00:00.000Z',
        message: 'status 200',
        added: {},
        changed: { http_status: { before: 'old', after: 200 }, same: { before: 5, after: 200 } },
        errors: [],
      },
      { id: 'b', time: '2026-12-01T10:00:00.000Z', message: 'nothing', added: {}, changed: {}, errors: [] },
    ]);
    expect(result.steps).toEqual([
      { stepIndex: 0, type: 'grok', matchedRows: 1 },
      { stepIndex: 1, type: 'grok', matchedRows: 1 },
    ]);

    state.logs = [stored('a', 'status 200', { same: 200 })];
    expect((await run([grok('status %{INT:same:int}')])).rows[0]).toMatchObject({ added: {}, changed: {} });
  });

  it('lets geoip and grok read the stored metadata', async () => {
    state.logs = [stored('a', 'x', { client_ip: '81.2.69.160', line: 'user=bob' })];
    const result = await run([
      { type: 'geoip', field: 'client_ip', target: 'geo' },
      grok('user=%{WORD:user}', 'line'),
    ]);
    expect(result.rows[0].added).toMatchObject({ user: 'bob', geo_country: 'United Kingdom' });
    expect(result.steps.map((s) => s.matchedRows)).toEqual([1, 1]);
  });

  it('shows what would be stored after the masking rules', async () => {
    useRules({ name: 'pw', pattern_type: 'custom', regex_pattern: 'password=\\S+', action: 'redact' });
    state.logs = [stored('a', 'password=hunter2 ok')];
    const result = await run([grok('password=%{NOTSPACE:pwd}')]);
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(result.rows[0].added.pwd).toBe('[REDACTED]');
  });

  it('does not show a log that masking would reject', async () => {
    useRules({ name: 'pw', pattern_type: 'custom', regex_pattern: 'password=\\S+', action: 'redact' });
    vi.spyOn(piiMaskingService, 'maskLogBatch').mockResolvedValueOnce([0]);
    state.logs = [stored('a', 'password=hunter2')];
    const result = await run([grok('password=%{NOTSPACE:pwd}')]);
    expect(result.rows[0]).toMatchObject({
      message: 'This log could not be masked, so it is not shown.',
      added: {},
      changed: {},
      errors: [],
    });
    expect(result.steps[0].matchedRows).toBe(0);
  });

  it('reports errors by row and step, records no metering event', async () => {
    state.logs = [stored('a', 'x')];
    const result = await run([grok('(')]);
    expect(result.rows[0].errors).toEqual([{ stepIndex: 0, error: expect.stringContaining('Invalid grok pattern') }]);
    expect(result.steps[0]).toEqual({ stepIndex: 0, type: 'grok', matchedRows: 0, reason: 'error' });
    expect(state.recorded).toEqual([]);
  });

  it('keeps a key called __proto__ as a field', async () => {
    state.logs = [stored('a', '{"__proto__":"x"}')];
    const result = await run([{ type: 'parser', parser: 'json' }]);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.getPrototypeOf(result.rows[0].added)).toBe(Object.prototype);
  });
});
