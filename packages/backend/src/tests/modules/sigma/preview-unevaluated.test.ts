import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../database/connection.js', () => ({ db: {} }));
vi.mock('../../../database/index.js', () => ({ db: {} }));
vi.mock('../../../database/reservoir.js', () => ({ reservoir: {} }));

import { previewRule } from '../../../modules/sigma/preview-service.js';

const log = (id: number, f: unknown) => ({
  id: String(id),
  time: new Date(),
  projectId: 'p',
  service: 's',
  level: 'info',
  message: 'm',
  metadata: { f },
});

describe('a preview of a rule too expensive for some logs', () => {
  it('says on how many it was not tried, and why', async () => {
    const rule = {
      id: 'r',
      title: 't',
      level: 'medium',
      status: 'stable',
      logsource: {},
      detection: { sel: { 'f|contains': Array.from({ length: 19_000 }, (_, i) => `zz${i}`) }, condition: 'sel' },
    } as any;
    const long = Array.from({ length: 1_000 }, (_, i) => `element${i}`);
    const result = await previewRule(
      { organizationId: 'o', rule, projectIds: ['p'], range: '24h', exceptions: [] },
      { query: async () => ({ logs: [log(1, 'short'), log(2, long), log(3, 'zz1')], hasMore: false }) as any }
    );
    expect(result).toMatchObject({ scanned: 3, matches: 1, notEvaluated: 1 });
    expect(result.evaluationError).toContain('too many comparisons');
  });
});
