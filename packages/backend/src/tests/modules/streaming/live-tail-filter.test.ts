import { describe, it, expect } from 'vitest';
import { parseLogQuery, type LogSearchQuery } from '@logtide/shared';
import {
  createLiveTailBatchFilter,
  createLiveTailFilter,
  toMatchableLog,
  type LiveTailLog,
} from '../../../modules/streaming/live-tail-filter.js';
import { GrokPool } from '../../../modules/log-pipeline/grok-pool.js';

function query(input: string): LogSearchQuery {
  const parsed = parseLogQuery(input);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.query;
}

const log = (overrides: Partial<LiveTailLog> = {}): LiveTailLog => ({
  service: 'api',
  level: 'info',
  message: 'user login timeout',
  metadata: { region: 'eu', hostname: 'web-1' },
  ...overrides,
});

describe('createLiveTailFilter', () => {
  it('passes everything without options', () => {
    const filter = createLiveTailFilter({});
    expect(filter(log())).toBe(true);
    expect(filter(log({ metadata: null }))).toBe(true);
    expect(filter(log({ service: 'worker', level: 'debug', message: '' }))).toBe(true);
  });

  it('applies service, level and hostname lists', () => {
    const filter = createLiveTailFilter({ services: ['api', 'web'], levels: ['info', 'error'], hostnames: ['web-1'] });
    expect(filter(log())).toBe(true);
    expect(filter(log({ service: 'worker' }))).toBe(false);
    expect(filter(log({ level: 'debug' }))).toBe(false);
    expect(filter(log({ metadata: { hostname: 'web-2' } }))).toBe(false);
    // a missing host fails a hostname list, as before
    expect(filter(log({ metadata: { region: 'eu' } }))).toBe(false);
    expect(filter(log({ metadata: null }))).toBe(false);
  });

  it('treats empty lists as no filter', () => {
    const filter = createLiveTailFilter({ services: [], levels: [], hostnames: [] });
    expect(filter(log({ metadata: null }))).toBe(true);
  });

  it('applies the query', () => {
    const filter = createLiveTailFilter({ query: query('timeout -debug region:eu') });
    expect(filter(log())).toBe(true);
    expect(filter(log({ metadata: { region: 'us' } }))).toBe(false);
    expect(filter(log({ message: 'debug login timeout' }))).toBe(false);
    expect(filter(log({ message: 'login ok' }))).toBe(false);
  });

  it('reads host clauses from metadata.hostname', () => {
    const filter = createLiveTailFilter({ query: query('host:web-1') });
    expect(filter(log())).toBe(true);
    expect(filter(log({ metadata: { hostname: 'web-2' } }))).toBe(false);
    expect(filter(log({ metadata: {} }))).toBe(false);

    const negated = createLiveTailFilter({ query: query('-host:web-1') });
    expect(negated(log())).toBe(false);
    expect(negated(log({ metadata: { hostname: 'web-2' } }))).toBe(true);
    // negated clauses match logs without the key
    expect(negated(log({ metadata: {} }))).toBe(true);
  });

  it('reads trace, session and span clauses from the log fields', () => {
    const traced = log({ traceId: 't-1', sessionId: 's-1', spanId: '00f067aa0ba902b7' });
    expect(createLiveTailFilter({ query: query('trace:t-1') })(traced)).toBe(true);
    expect(createLiveTailFilter({ query: query('session:s-1') })(traced)).toBe(true);
    expect(createLiveTailFilter({ query: query('span:00f067aa0ba902b7') })(traced)).toBe(true);
    expect(createLiveTailFilter({ query: query('trace:t-2') })(traced)).toBe(false);
    expect(createLiveTailFilter({ query: query('trace:t-1') })(log({ traceId: null }))).toBe(false);
  });

  it('combines lists and query with AND', () => {
    const filter = createLiveTailFilter({ services: ['api'], query: query('region:eu') });
    expect(filter(log())).toBe(true);
    expect(filter(log({ service: 'worker' }))).toBe(false);
    expect(filter(log({ metadata: { region: 'us', hostname: 'web-1' } }))).toBe(false);
  });

  it('ignores a non-string metadata hostname', () => {
    const listFilter = createLiveTailFilter({ hostnames: ['42'] });
    expect(listFilter(log({ metadata: { hostname: 42 } }))).toBe(false);
    const clauseFilter = createLiveTailFilter({ query: query('host:42') });
    expect(clauseFilter(log({ metadata: { hostname: 42 } }))).toBe(false);
    expect(createLiveTailFilter({ query: query('-host:42') })(log({ metadata: { hostname: 42 } }))).toBe(true);
  });
});

describe('toMatchableLog', () => {
  it('takes the host from metadata.hostname when the log has no top-level host', () => {
    expect(toMatchableLog(log()).hostname).toBe('web-1');
    expect(toMatchableLog(log({ hostname: 'top' })).hostname).toBe('top');
    expect(toMatchableLog(log({ metadata: { hostname: 7 } })).hostname ?? null).toBeNull();
    expect(toMatchableLog(log({ metadata: undefined })).hostname ?? null).toBeNull();
  });

  it('keeps the matchable fields', () => {
    const matchable = toMatchableLog(log({ traceId: 't', sessionId: 's', spanId: 'p' }));
    expect(matchable).toMatchObject({
      message: 'user login timeout',
      level: 'info',
      service: 'api',
      traceId: 't',
      sessionId: 's',
      spanId: 'p',
      metadata: { region: 'eu', hostname: 'web-1' },
    });
  });
});

describe('numeric comparisons', () => {
  it('match numbers and decimal strings in metadata', () => {
    const filter = createLiveTailFilter({ query: query('status:>=500 status:<600') });
    expect(filter(log({ metadata: { status: 503 } }))).toBe(true);
    expect(filter(log({ metadata: { status: '503' } }))).toBe(true);
    expect(filter(log({ metadata: { status: 600 } }))).toBe(false);
    expect(filter(log({ metadata: { status: 'x' } }))).toBe(false);
    expect(filter(log({ metadata: { status: true } }))).toBe(false);
    expect(filter(log({ metadata: null }))).toBe(false);
  });
});

describe('createLiveTailBatchFilter', () => {
  const org = async () => 'org-1';
  const messages = (rows: LiveTailLog[]) => rows.map((r) => r.message);

  it('runs the regexes off the main thread and keeps the rest of the query', async () => {
    const pool = new GrokPool({ size: 2 });
    try {
      const filter = createLiveTailBatchFilter(
        { levels: ['info'], query: query('(~("^user \\d+$")) OR (path:~i("/API/")) -~("skip")') },
        org,
        pool,
      );
      const result = await filter([
        log({ message: 'user 12' }),
        log({ message: 'user 12', level: 'error' }),
        log({ message: 'other', metadata: { path: '/api/x' } }),
        log({ message: 'other skip', metadata: { path: '/api/x' } }),
        log({ message: 'user x' }),
      ]);
      expect(messages(result.matched)).toEqual(['user 12', 'other']);
      expect(result.incomplete).toBe(false);
    } finally {
      await pool.close();
    }
  });

  it('leaves out a log a regex did not finish on, under a negation too', async () => {
    const pool = new GrokPool({ size: 2, valueBudgetMs: 50 });
    try {
      const filter = createLiveTailBatchFilter({ query: query('-~("^(a+)+$")') }, org, pool);
      let ticks = 0;
      const timer = setInterval(() => ticks++, 5);
      const result = await filter([log({ message: 'fine' }), log({ message: `${'a'.repeat(40)}!` }), log({ message: 'late' })]);
      clearInterval(timer);
      expect(messages(result.matched)).toEqual(['fine']);
      expect(result.incomplete).toBe(true);
      // The event loop kept turning while the thread was stuck.
      expect(ticks).toBeGreaterThan(3);
      // Suspended for this organization now.
      expect((await filter([log({ message: 'fine' })])).matched).toEqual([]);
    } finally {
      await pool.close();
    }
  });
});
