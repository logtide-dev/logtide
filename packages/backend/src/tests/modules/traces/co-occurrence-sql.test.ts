import { describe, it, expect, afterEach, vi } from 'vitest';
import { pool } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { TracesService } from '../../../modules/traces/service.js';

const FROM = new Date('2025-01-01T00:00:00Z');
const TO = new Date('2025-01-02T00:00:00Z');

function run(projectId: string | string[]) {
  vi.spyOn(reservoir, 'getEngineType').mockReturnValue('timescale' as any);
  const query = vi.spyOn(pool, 'query').mockResolvedValue({ rows: [] } as any);
  return (new TracesService() as any).getLogCoOccurrenceEdges(projectId, FROM, TO).then(() => query.mock.calls[0] as [string, unknown[]]);
}

describe('getLogCoOccurrenceEdges SQL', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the single project query as it was', async () => {
    const [sql, params] = await run('p1');
    expect(sql).toContain('WHERE a.project_id = $1');
    expect(sql).toContain('AND a.project_id = b.project_id');
    expect(sql).not.toContain('ANY');
    expect(params).toEqual(['p1', FROM, TO]);
  });

  it('uses ANY and no same project join for a list', async () => {
    const [sql, params] = await run(['p1', 'p2']);
    expect(sql).toContain('a.project_id = ANY($1)');
    expect(sql).toContain('b.project_id = ANY($1)');
    expect(sql).not.toContain('a.project_id = b.project_id');
    expect(params).toEqual([['p1', 'p2'], FROM, TO]);
  });
});
