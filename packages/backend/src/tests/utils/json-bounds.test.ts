import { describe, it, expect } from 'vitest';
import { measureJson, MAX_OPENINGS, TooManyValuesError } from '../../utils/json-bounds.js';

const many = (n: number, item: string) => '[' + new Array(n).fill(item).join(',') + ']';
const measure = (text: string) => measureJson(Buffer.from(text));

describe('the values of a JSON body', () => {
  it('lets through 100,000 rich logs', async () => {
    const log = JSON.stringify({ service: 'a', level: 'error', message: 'failed [2] {502}', metadata: { http: { tags: ['x'], headers: {} }, stack: ['a', 'b'] } });
    expect((await measure(many(100_000, log))).records).toBe(100_000);
  });

  it('refuses more objects and arrays than that, saying how to split', async () => {
    for (const item of ['{}', '[]']) {
      const refused = await measure(many(MAX_OPENINGS + 1, item)).catch((e) => e);
      expect(refused).toBeInstanceOf(TooManyValuesError);
      expect(refused.statusCode).toBe(413);
      expect(refused.message).toContain('smaller batches');
    }
  });

  it('gives way while it counts', async () => {
    let turns = 0;
    const tick = setInterval(() => turns++, 1);
    await measure(many(MAX_OPENINGS - 1, '{}'));
    clearInterval(tick);
    expect(turns).toBeGreaterThan(0);
  });

  it('counts what is written, not what is quoted', async () => {
    expect(await measure('{"a":"[{,:\\\\\\"{","b":[1,2,{}]}')).toEqual({
      openings: 3, fields: 2, strings: 3, separators: 3, wide: 0, records: 1,
    });
  });

  it('counts the bytes of the texts outside Latin-1', async () => {
    expect((await measure('["abc\u4e00","\u00e9"]')).wide).toBe(6);
  });

  it.each([
    ['a list', '[{"m":{"a":[1,2]}},{}]', 2],
    ['a batch', '{"logs":[{"tags":["a","b"]},{},{}]}', 4],
    ['lines', '{"m":1}\n{"m":2}\n', 2],
    ['an OTLP export', '{"resourceLogs":[{"scopeLogs":[{"log_records":[{},{"attributes":[{},{}]}]}]}]}', 3],
    ['a name with an escape', '{"l\\u006fgs":[{},{}]}', 3],
  ])('knows the records of %s', async (_name, text, records) => {
    expect((await measure(text)).records).toBe(records);
  });
});
