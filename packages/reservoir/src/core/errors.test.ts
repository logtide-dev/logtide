import { describe, it, expect } from 'vitest';
import { QueryTimeoutError, asQueryTimeout } from './errors.js';

describe('QueryTimeoutError', () => {
  it('carries the limit and its name', () => {
    const cause = new Error('boom');
    const err = new QueryTimeoutError(30000, cause);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('QueryTimeoutError');
    expect(err.timeoutMs).toBe(30000);
    expect(err.cause).toBe(cause);
  });
});

describe('asQueryTimeout', () => {
  const timeouts: [string, unknown][] = [
    ['mongo code 50', { code: 50 }],
    ['mongo MaxTimeMSExpired', { codeName: 'MaxTimeMSExpired' }],
    ['clickhouse code 159', { code: '159' }],
    ['clickhouse TIMEOUT_EXCEEDED', { type: 'TIMEOUT_EXCEEDED' }],
    ['clickhouse client timeout', new Error('Timeout error.')],
    ['postgres 57014', { code: '57014' }],
    ['postgres 57014 behind a cause', { cause: { code: '57014' } }],
  ];
  for (const [label, err] of timeouts) {
    it(`maps ${label}`, () => {
      const mapped = asQueryTimeout(err, 30000);
      expect(mapped).toBeInstanceOf(QueryTimeoutError);
      expect(mapped?.timeoutMs).toBe(30000);
      expect(mapped?.cause).toBe(err);
    });
  }

  it('with an engine, only that engine\'s codes are timeouts', () => {
    // ClickHouse code 50 is UNKNOWN_TYPE.
    const chUnknownType = { code: '50', type: 'UNKNOWN_TYPE' };
    expect(asQueryTimeout(chUnknownType, 1, 'clickhouse')).toBeNull();
    expect(asQueryTimeout(chUnknownType, 1)).toBeNull();
    expect(asQueryTimeout({ code: 159 }, 1, 'mongodb')).toBeNull();
    expect(asQueryTimeout({ code: 50 }, 1, 'timescale')).toBeNull();
    expect(asQueryTimeout({ code: '57014' }, 1, 'clickhouse')).toBeNull();
    expect(asQueryTimeout({ code: 50 }, 1, 'mongodb')).toBeInstanceOf(QueryTimeoutError);
    expect(asQueryTimeout({ code: '159' }, 1, 'clickhouse')).toBeInstanceOf(QueryTimeoutError);
    expect(asQueryTimeout({ code: '57014' }, 1, 'timescale')).toBeInstanceOf(QueryTimeoutError);
  });

  it('follows cause up to three levels, not further', () => {
    expect(asQueryTimeout({ cause: { cause: { cause: { code: 50 } } } }, 1)).toBeInstanceOf(QueryTimeoutError);
    expect(asQueryTimeout({ cause: { cause: { cause: { cause: { code: 50 } } } } }, 1)).toBeNull();
  });

  it('returns null for anything else', () => {
    expect(asQueryTimeout(new Error('x'), 30000)).toBeNull();
    expect(asQueryTimeout(null, 30000)).toBeNull();
    expect(asQueryTimeout({ code: 51 }, 30000)).toBeNull();
    expect(asQueryTimeout(undefined, 30000)).toBeNull();
    expect(asQueryTimeout('57014', 30000)).toBeNull();
  });

  it('returns an existing QueryTimeoutError unchanged', () => {
    const err = new QueryTimeoutError(5);
    expect(asQueryTimeout(err, 30000)).toBe(err);
  });
});
