import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PipelineExecutor } from '../../../modules/log-pipeline/pipeline-executor.js';
import { grokPool, type GrokBatchResult } from '../../../modules/log-pipeline/grok-pool.js';
import type { LogForPipeline, PipelineStep } from '../../../modules/log-pipeline/types.js';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('../../../modules/siem/geolite2-service.js', () => ({ geoLite2Service: { lookup } }));

const GEO = { country: 'United Kingdom', countryCode: 'GB', city: 'London', latitude: 51.5, longitude: -0.12 };
const NGINX = '81.2.69.160 - - [01/Jan/2024:00:00:00 +0000] "GET /api?x=1 HTTP/1.1" 200 512 "-" "curl/7"';

const log = (message: string, metadata: Record<string, unknown> | null = null): LogForPipeline => ({
  id: 'id',
  time: new Date(0),
  message,
  metadata,
});
let n = 0;
const opts = () => ({ organizationId: 'org', pipelineId: `pipeline-${++n}` });
const outcome = (values: string[], over: Partial<GrokBatchResult>): GrokBatchResult => ({
  outcome: 'ok',
  groups: values.map(() => ({})),
  elapsedMs: 1,
  waitedMs: 0,
  ...over,
});

beforeEach(() => {
  lookup.mockReset().mockImplementation((ip: string) => (ip === '81.2.69.160' ? { ip, ...GEO } : null));
});
afterEach(() => vi.restoreAllMocks());

describe('executeBatch results', () => {
  const cases: Array<[string, LogForPipeline, PipelineStep[]]> = [
    ['nginx', log(NGINX), [{ type: 'parser', parser: 'nginx' }]],
    ['apache', log(NGINX), [{ type: 'parser', parser: 'apache' }]],
    ['syslog', log('Jan  1 00:00:00 host sshd[12]: hi'), [{ type: 'parser', parser: 'syslog' }]],
    ['logfmt', log('a=1 b="two words"'), [{ type: 'parser', parser: 'logfmt' }]],
    ['odoo', log('2026-01-01 10:00:00,123 42 INFO db odoo.http: hello'), [{ type: 'parser', parser: 'odoo' }]],
    ['json', log('{"a":{"b":[1,2]}}'), [{ type: 'parser', parser: 'json' }]],
    ['grok', log('user=bob took 15ms'), [{ type: 'grok', pattern: 'user=%{WORD:user} took %{INT:ms:int}ms' }]],
    ['geoip', log('x', { ip: '81.2.69.160' }), [{ type: 'geoip', field: 'ip', target: 'geo' }]],
    ['no match', log('plain'), [{ type: 'parser', parser: 'json' }, { type: 'grok', pattern: '%{IPV4:ip}' }]],
  ];

  it.each(cases)('%s: same as execute, for every log of the batch', async (_name, entry, steps) => {
    const single = await PipelineExecutor.execute(entry, steps);
    const batch = await PipelineExecutor.executeBatch([log('other'), entry, entry], steps, opts());
    expect(batch.logs).toHaveLength(3);
    expect(batch.failures).toEqual([]);
    for (const result of batch.logs.slice(1)) {
      expect(result.merged).toEqual(single.merged);
      expect(result.steps.map((s) => s.extracted)).toEqual(single.steps.map((s) => s.extracted));
    }
  });

  it('extracts and converts grok fields', async () => {
    const { logs } = await PipelineExecutor.executeBatch(
      [log('user=bob took 15ms'), log('nope'), log('user=eve took 7ms')],
      [{ type: 'grok', pattern: 'user=%{WORD:user} took %{INT:ms:int}ms' }],
      opts()
    );
    expect(logs.map((l) => l.merged)).toEqual([{ user: 'bob', ms: 15 }, {}, { user: 'eve', ms: 7 }]);
    expect(logs[0].origins).toEqual({
      user: { source: 'message', from: 'message', stepIndex: 0 },
      ms: { source: 'message', from: 'message', stepIndex: 0 },
    });
  });

  it('gives a field to the first step that sets it', async () => {
    const { logs } = await PipelineExecutor.executeBatch(
      [log('a=1 b=2')],
      [{ type: 'grok', pattern: 'b=%{WORD:a}' }, { type: 'parser', parser: 'logfmt' }],
      opts()
    );
    expect(logs[0].merged).toEqual({ a: '2', b: '2' });
    expect(logs[0].origins.a.stepIndex).toBe(0);
    expect(logs[0].origins.b.stepIndex).toBe(1);
  });

  it('shows later steps the extracted value, not the received one', async () => {
    const { logs } = await PipelineExecutor.executeBatch(
      [log('from 81.2.69.160', { client_ip: '-' })],
      [
        { type: 'grok', pattern: 'from %{IPV4:client_ip}' },
        { type: 'geoip', field: 'client_ip', target: 'geo' },
      ],
      opts()
    );
    expect(lookup).toHaveBeenCalledWith('81.2.69.160');
    expect(logs[0].merged.geo_country).toBe('United Kingdom');
    expect(logs[0].origins.geo_country).toEqual({ source: 'client_ip', from: 'extracted', stepIndex: 1 });
  });

  it('records where a grok source comes from, the fallback to the message included', async () => {
    const steps: PipelineStep[] = [{ type: 'grok', source: 'raw', pattern: 'v=%{WORD:v}' }];
    const { logs } = await PipelineExecutor.executeBatch(
      [log('v=msg', { raw: 'v=meta' }), log('v=msg'), log('v=msg', { raw: 7 }), log('v=msg', { raw: { v: 1 } })],
      steps,
      opts()
    );
    expect(logs.map((l) => l.merged.v)).toEqual(['meta', 'msg', undefined, undefined]);
    expect(logs[0].origins.v).toEqual({ source: 'raw', from: 'metadata', stepIndex: 0 });
    expect(logs[1].origins.v).toEqual({ source: 'message', from: 'message', stepIndex: 0 });
  });

  it('tells a metadata key called message from the log message', async () => {
    const { logs } = await PipelineExecutor.executeBatch(
      [log('v=msg', { message: 'v=meta' })],
      [{ type: 'grok', source: 'message', pattern: 'v=%{WORD:v}' }],
      opts()
    );
    expect(logs[0].merged.v).toBe('meta');
    expect(logs[0].origins.v).toEqual({ source: 'message', from: 'metadata', stepIndex: 0 });
  });

  it('does not let an undefined value of a parser take the place of a real one', async () => {
    const { logs } = await PipelineExecutor.executeBatch(
      [log('<34>1 2026-01-01T00:00:00Z - app 12 ID - hello', { hostname: 'web-1' })],
      [{ type: 'parser', parser: 'syslog' }],
      opts()
    );
    expect(logs[0].merged.appname).toBe('app');
    expect('hostname' in logs[0].merged).toBe(false);
  });

  it('returns one empty result per log without steps, and nothing for an empty batch', async () => {
    expect((await PipelineExecutor.executeBatch([log('a')], [], opts())).logs).toEqual([{ merged: {}, origins: {}, steps: [] }]);
    expect(await PipelineExecutor.executeBatch([], [{ type: 'parser', parser: 'json' }], opts())).toMatchObject({ logs: [], failures: [] });
  });
});

describe('executeBatch safety', () => {
  it('does not modify its input', async () => {
    const input = [log('from 81.2.69.160 a=1 b=2', { client_ip: '-', nested: { a: 1 } }), log('x')];
    const steps: PipelineStep[] = [
      { type: 'grok', pattern: 'from %{IPV4:client_ip}' },
      { type: 'geoip', field: 'client_ip', target: 'nested' },
      { type: 'parser', parser: 'logfmt' },
    ];
    const before = structuredClone({ input, steps });
    await PipelineExecutor.executeBatch(input, steps, opts());
    expect({ input, steps }).toEqual(before);
  });

  it('keeps prototypes out of reach of keys in a JSON message', async () => {
    const message = '{"__proto__":{"polluted":true},"constructor":"c","toString":"t","ok":1}';
    const { logs, failures } = await PipelineExecutor.executeBatch(
      [log(message)],
      [{ type: 'parser', parser: 'json' }, { type: 'grok', pattern: '(?<x>)%{WORD:__proto__}' }],
      opts()
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(logs[0].merged)).toBe(Object.prototype);
    expect((logs[0].merged as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(logs[0].merged).sort()).toEqual(['constructor', 'ok', 'toString']);
    expect(logs[0].merged.constructor).toBe('c');
    expect(failures).toEqual([]);
  });

  it('does not take inherited names of metadata for fields', async () => {
    const { logs } = await PipelineExecutor.executeBatch(
      [log('v=1', { a: 1 })],
      [{ type: 'grok', source: 'constructor', pattern: 'v=%{WORD:v}' }],
      opts()
    );
    expect(logs[0].merged.v).toBe('1');
  });

  it('uses the steps read at the start, whatever happens to the array', async () => {
    const steps: PipelineStep[] = [
      { type: 'grok', pattern: 'a=%{WORD:a}' },
      { type: 'grok', pattern: 'b=%{WORD:b}' },
    ];
    const running = PipelineExecutor.executeBatch([log('a=1 b=2')], steps, opts());
    (steps[1] as { pattern: string }).pattern = 'b=%{WORD:changed}';
    steps.push({ type: 'parser', parser: 'logfmt' });
    steps.shift();
    const { logs } = await running;
    expect(logs[0].merged).toEqual({ a: '1', b: '2' });
    expect(logs[0].steps).toHaveLength(2);
  });

  it('gives the event loop back during a large batch', async () => {
    let turns = 0;
    let going = true;
    const tick = () => {
      turns++;
      if (going) setImmediate(tick);
    };
    setImmediate(tick);
    await PipelineExecutor.executeBatch(Array.from({ length: 1000 }, () => log(NGINX)), [{ type: 'parser', parser: 'nginx' }], opts());
    going = false;
    expect(turns).toBeGreaterThanOrEqual(9);
  });
});

describe('executeBatch failures', () => {
  it('goes on after a step in error and reports it once', async () => {
    const { logs, failures } = await PipelineExecutor.executeBatch(
      [log('{"k":1}'), log('{"k":2}')],
      [
        { type: 'grok', pattern: '%{NOPE:x}' },
        { type: 'grok', pattern: '(%{WORD:x}' },
        { type: 'parser', parser: 'json' },
      ],
      opts()
    );
    expect(failures).toEqual([
      { stepIndex: 0, reason: 'error', count: 2, message: 'Unknown grok pattern: NOPE' },
      { stepIndex: 1, reason: 'error', count: 2, message: 'Invalid grok pattern: not a valid regular expression' },
    ]);
    expect(logs.map((l) => l.merged)).toEqual([{ k: 1 }, { k: 2 }]);
    expect(logs[0].steps.map((s) => !!s.error)).toEqual([true, true, false]);
  });

  it('survives a pool that rejects', async () => {
    vi.spyOn(grokPool, 'run').mockRejectedValue(new Error('boom'));
    const { logs, failures } = await PipelineExecutor.executeBatch([log('a=1 b=2')], [{ type: 'grok', pattern: 'a' + '%{WORD:a}' }, { type: 'parser', parser: 'logfmt' }], opts());
    expect(failures).toMatchObject([{ stepIndex: 0, reason: 'error', count: 1 }]);
    expect(logs[0].merged).toEqual({ a: '1', b: '2' });
  });

  it('keeps the fields that were ready when a pattern times out', async () => {
    const { logs, failures } = await PipelineExecutor.executeBatch(
      [log('aaaa'), log('a'.repeat(60) + '!'), log('aaaa')],
      [{ type: 'grok', pattern: '^(?:a|aa)+(?<last>a)$' }, { type: 'grok', pattern: '^(?:a|aa)+%{WORD:tail}$' }],
      opts()
    );
    // The first pattern has no %{...} field, so it extracts nothing.
    expect(logs[0].merged).toEqual({ tail: expect.any(String) });
    expect(logs[1].merged).toEqual({});
    expect(logs[1].steps[1].error).toBeDefined();
    expect(failures).toEqual([{ stepIndex: 1, reason: 'timeout', count: 2, message: expect.any(String) }]);
  });

  it('shares one execution budget and one wait among the steps', async () => {
    const run = vi.spyOn(grokPool, 'run').mockImplementation(async ({ values }) => outcome(values, { elapsedMs: 700, waitedMs: 3000 }));
    const step = (name: string): PipelineStep => ({ type: 'grok', pattern: `%{WORD:${name}}` });
    const { failures } = await PipelineExecutor.executeBatch([log('x'), log('y')], [step('a'), step('b'), step('c'), { type: 'parser', parser: 'nginx' }], opts());
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0].budgetMs).toBeLessThanOrEqual(1000);
    expect(run.mock.calls[0][0].budgetMs).toBeGreaterThan(900);
    expect(run.mock.calls[1][0].budgetMs).toBeLessThanOrEqual(300);
    expect(run.mock.calls[1][0].waitMs).toBeLessThanOrEqual(2000);
    expect(failures).toMatchObject([
      { stepIndex: 2, reason: 'timeout', count: 2 },
      { stepIndex: 3, reason: 'timeout', count: 2 },
    ]);
  });

  it('does not wait again for a thread after an overload, and does not count it as a timeout', async () => {
    const run = vi.spyOn(grokPool, 'run').mockImplementation(async ({ values }) =>
      outcome(values, { outcome: 'overload', groups: values.map(() => undefined), elapsedMs: 0, waitedMs: 5000 })
    );
    const o = opts();
    const steps: PipelineStep[] = [{ type: 'grok', pattern: '%{WORD:a}' }, { type: 'grok', pattern: '%{WORD:b}' }, { type: 'parser', parser: 'logfmt' }];
    for (let i = 0; i < 4; i++) {
      const { logs, failures } = await PipelineExecutor.executeBatch([log('x=1 y=2')], steps, o);
      expect(failures.map((f) => [f.stepIndex, f.reason])).toEqual([[0, 'overload'], [1, 'overload']]);
      expect(logs[0].merged).toEqual({ x: '1', y: '2' });
    }
    expect(run).toHaveBeenCalledTimes(4);
  });
});

describe('executeBatch stored values', () => {
  it('drops what is nested too deep to be stored, never the log', async () => {
    const deep = '{"a":'.repeat(9000) + '1' + '}'.repeat(9000);
    const { logs, failures } = await PipelineExecutor.executeBatch(
      [log(`{"ok":{"b":[1,{"c":2}]},"deep":${deep},"list":[${'['.repeat(9000)}${']'.repeat(9000)},7]}`)],
      [{ type: 'parser', parser: 'json' }],
      opts()
    );
    expect(failures).toEqual([]);
    expect(() => JSON.stringify(logs)).not.toThrow();
    expect(logs[0].merged.ok).toEqual({ b: [1, { c: 2 }] });
    expect((logs[0].merged.list as unknown[])[1]).toBe(7);
  });

  it('replaces characters jsonb rejects, in values and keys', async () => {
    const { logs } = await PipelineExecutor.executeBatch(
      [log('{"a":"x\\ud800y","b\\udc00":{"c\\u0000":["\\u0000z","\\ud83d\\ude00"]},"\\u0000__proto__":{"p":1}}')],
      [{ type: 'parser', parser: 'json' }],
      opts()
    );
    expect(logs[0].merged).toEqual({ a: 'x\ufffdy', 'b\ufffd': { c: ['z', '\u{1f600}'] } });
    expect((logs[0].merged as Record<string, unknown>).p).toBeUndefined();
  });

  it('keeps the text a number was read from when it is written differently', async () => {
    const { logs } = await PipelineExecutor.executeBatch(
      [log('pin=1e3 n=20')],
      [{ type: 'grok', pattern: 'pin=%{NUMBER:pin:float} n=%{INT:n:int}' }],
      opts()
    );
    expect(logs[0].merged).toEqual({ pin: 1000, n: 20 });
    expect(logs[0].matched).toEqual({ pin: '1e3' });
  });
});

describe('executeBatch and other work', () => {
  it('looks up a large geoip batch well within the budget, other batches running', async () => {
    const batch = () => PipelineExecutor.executeBatch(
      Array.from({ length: 1000 }, () => log('x', { ip: '81.2.69.160' })),
      [{ type: 'geoip', field: 'ip', target: 'geo' }],
      opts()
    );
    // 20 us a lookup: 20 ms for a batch, 800 ms and more for all of them.
    lookup.mockImplementation((ip: string) => {
      const end = performance.now() + 0.02;
      while (performance.now() < end);
      return { ip, ...GEO };
    });
    const results = await Promise.all(Array.from({ length: 40 }, batch));
    for (const { failures, run } of results) {
      expect(failures).toEqual([]);
      expect(run.usedMs).toBeLessThan(500);
    }
  }, 30_000);

  it('does not let a slow preview suspend the pattern for ingestion', async () => {
    const steps: PipelineStep[] = [{ type: 'grok', pattern: '^(?:a|aa)+$|%{WORD:w} ok preview' }];
    await PipelineExecutor.execute(log('a'.repeat(60) + '!'), steps, { organizationId: 'org' });
    const { logs, failures } = await PipelineExecutor.executeBatch([log('fine ok preview')], steps, opts());
    expect(failures).toEqual([]);
    expect(logs[0].merged).toEqual({ w: 'fine' });
  });
});

describe('executeBatch suspension of a pipeline', () => {
  const steps: PipelineStep[] = [{ type: 'grok', pattern: '%{WORD:a}' }, { type: 'parser', parser: 'logfmt' }];
  const expire = (values: string[], budgetMs: number) =>
    outcome(values, { outcome: 'timeout', groups: values.map(() => undefined), elapsedMs: budgetMs });

  it('skips the grok steps for 10 minutes after 3 expired batches in a row', async () => {
    const run = vi.spyOn(grokPool, 'run').mockImplementation(async ({ values, budgetMs }) => expire(values, budgetMs));
    const o = opts();
    for (let i = 0; i < 3; i++) await PipelineExecutor.executeBatch([log('x=1 y=2')], steps, o);
    expect(run).toHaveBeenCalledTimes(3);

    const { logs, failures } = await PipelineExecutor.executeBatch([log('x=1 y=2')], steps, o);
    expect(run).toHaveBeenCalledTimes(3);
    expect(failures).toMatchObject([{ stepIndex: 0, reason: 'timeout', count: 1 }]);
    expect(logs[0].merged).toEqual({ x: '1', y: '2' }); // the other steps still run

    // Another pipeline, or this one with a new pattern, is not affected.
    await PipelineExecutor.executeBatch([log('x')], steps, opts());
    expect(run).toHaveBeenCalledTimes(4);

    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start + 9 * 60_000);
    await PipelineExecutor.executeBatch([log('x')], steps, o);
    expect(run).toHaveBeenCalledTimes(4);
    now.mockReturnValue(start + 10 * 60_000 + 1);
    await PipelineExecutor.executeBatch([log('x')], steps, o);
    expect(run).toHaveBeenCalledTimes(5);
  });

  it('runs again as soon as the grok steps are edited', async () => {
    const run = vi.spyOn(grokPool, 'run').mockImplementation(async ({ values, budgetMs }) => expire(values, budgetMs));
    const o = opts();
    for (let i = 0; i < 4; i++) await PipelineExecutor.executeBatch([log('x')], steps, o);
    expect(run).toHaveBeenCalledTimes(3);
    await PipelineExecutor.executeBatch([log('x')], [{ type: 'grok', pattern: '%{INT:a}' }], o);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('is not lifted by a good batch that was already running', async () => {
    let finish = () => {};
    const run = vi.spyOn(grokPool, 'run').mockImplementationOnce(
      ({ values }) => new Promise((resolve) => (finish = () => resolve(outcome(values, {}))))
    );
    run.mockImplementation(async ({ values, budgetMs }) => expire(values, budgetMs));
    const o = opts();
    const early = PipelineExecutor.executeBatch([log('x')], steps, o);
    for (let i = 0; i < 3; i++) await PipelineExecutor.executeBatch([log('x')], steps, o);
    finish();
    await early;
    await PipelineExecutor.executeBatch([log('x')], steps, o);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('counts only batches in a row, and not the ones without a pipeline', async () => {
    let expired = true;
    const run = vi.spyOn(grokPool, 'run').mockImplementation(async ({ values, budgetMs }) => (expired ? expire(values, budgetMs) : outcome(values, {})));
    const o = opts();
    for (const e of [true, true, false, true, true, true]) {
      expired = e;
      await PipelineExecutor.executeBatch([log('x')], steps, o);
    }
    expect(run).toHaveBeenCalledTimes(6);
    await PipelineExecutor.executeBatch([log('x')], steps, o);
    expect(run).toHaveBeenCalledTimes(6);

    expired = true;
    for (let i = 0; i < 5; i++) await PipelineExecutor.executeBatch([log('x')], steps, { organizationId: 'org' });
    expect(run).toHaveBeenCalledTimes(11);
  });

  it('does not count a single slow value as an expired batch', async () => {
    const run = vi.spyOn(grokPool, 'run').mockImplementation(async ({ values }) =>
      outcome(values, { outcome: 'timeout', groups: values.map(() => undefined), elapsedMs: 100 })
    );
    const o = opts();
    for (let i = 0; i < 5; i++) await PipelineExecutor.executeBatch([log('x')], steps, o);
    expect(run).toHaveBeenCalledTimes(5);
  });
});
