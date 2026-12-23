import { afterEach, describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../../database/index.js', () => {
  const query: Record<string, unknown> = {};
  for (const name of ['selectFrom', 'selectAll', 'where', 'orderBy']) query[name] = () => query;
  query.executeTakeFirst = reads;
  return { db: query };
});

import { PipelineService } from '../../../modules/log-pipeline/service.js';

afterEach(() => vi.useRealTimers());

describe('pipeline cache', () => {
  // Processes do not tell each other about an edit: the cache is how late one can learn of it.
  it('reads the pipeline again after 60 seconds', async () => {
    vi.useFakeTimers();
    const service = new PipelineService();

    await service.getForProject('p', 'o');
    vi.advanceTimersByTime(59_999);
    await service.getForProject('p', 'o');
    expect(reads).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await service.getForProject('p', 'o');
    expect(reads).toHaveBeenCalledTimes(2);
  });
});
