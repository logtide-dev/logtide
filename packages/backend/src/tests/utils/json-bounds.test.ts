import { describe, it, expect } from 'vitest';
import { assertParseable, needsCounting, MAX_OPENINGS, TooManyValuesError } from '../../utils/json-bounds.js';

const many = (n: number, item: string) => '[' + new Array(n).fill(item).join(',') + ']';

describe('the bound on a large JSON body', () => {
  it('lets through 100,000 rich logs', async () => {
    const log = JSON.stringify({ service: 'a', level: 'error', message: 'failed [2] {502}', metadata: { http: { tags: ['x'], headers: {} }, stack: ['a', 'b'] } });
    const body = many(100_000, log);
    expect(needsCounting(body)).toBe(true);
    await expect(assertParseable(body)).resolves.toBeUndefined();
  });

  it('refuses more objects and arrays than that, saying how to split', async () => {
    for (const item of ['{}', '[]']) {
      const refused = await assertParseable(many(MAX_OPENINGS + 1, item)).catch((e) => e);
      expect(refused).toBeInstanceOf(TooManyValuesError);
      expect(refused.statusCode).toBe(413);
      expect(refused.message).toContain('smaller batches');
    }
  });

  it('gives way while it counts', async () => {
    let turns = 0;
    const tick = setInterval(() => turns++, 1);
    await assertParseable(many(MAX_OPENINGS - 1, '{}'));
    clearInterval(tick);
    expect(turns).toBeGreaterThan(0);
  });

  it('does not look at a small body', () => {
    expect(needsCounting('{"logs":[]}')).toBe(false);
  });
});
