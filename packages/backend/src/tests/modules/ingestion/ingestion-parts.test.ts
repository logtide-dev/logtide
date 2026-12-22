import { describe, it, expect } from 'vitest';
import { ingestionService, PART_SIZE } from '../../../modules/ingestion/service.js';
import { db } from '../../../database/index.js';
import { createTestContext } from '../../helpers/factories.js';

describe('a batch longer than one part', () => {
  it('is stored whole, and names a rejected log by its place in the request', async () => {
    const ctx = await createTestContext();
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 120; i++) deep = { deep };
    const total = PART_SIZE * 2 + 10;
    const logs = Array.from({ length: total }, (_, i) => ({
      time: new Date().toISOString(),
      service: 'parts',
      level: 'info' as const,
      message: `log ${i}`,
      ...(i === PART_SIZE + 3 ? { metadata: deep } : {}),
    }));

    const result = await ingestionService.ingestLogs(logs, ctx.project.id);

    expect(result.received).toBe(total - 1);
    expect(result.rejected).toEqual([{ index: PART_SIZE + 3, reason: 'nested_too_deep' }]);
    const stored = await db
      .selectFrom('logs')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('project_id', '=', ctx.project.id)
      .executeTakeFirstOrThrow();
    expect(Number(stored.n)).toBe(total - 1);
  });
});
