import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogInput } from '@logtide/shared';
import { piiMaskingService, type SpanMaskInput } from '../../../modules/pii-masking/service.js';
import { BUILTIN_CONTENT_RULES } from '../../../modules/pii-masking/built-in-rules.js';
import { ingestRegexPool, RegexBusyError } from '../../../utils/regex/match-run.js';

const state = vi.hoisted(() => ({ rules: {} as Record<string, Array<Record<string, unknown>>>, told: [] as unknown[] }));
vi.mock('../../../database/index.js', () => {
  const query = (table: string) => {
    let organizationId = '';
    const q: Record<string, unknown> = {};
    for (const m of ['selectAll', 'select', 'orderBy']) q[m] = () => q;
    q.where = (...args: unknown[]) => {
      if (args[0] === 'organization_id') organizationId = String(args[2]);
      return q;
    };
    q.execute = async () => (table === 'pii_masking_rules' ? (state.rules[organizationId] ?? []) : []);
    q.executeTakeFirst = async () => ({ salt: 'salt' });
    return q;
  };
  return { db: { selectFrom: query } };
});
vi.mock('../../../modules/pii-masking/slow-rule-notice.js', () => ({
  notifySlowRules: (organizationId: string, kind: string, slow: Map<string, number>) => state.told.push([organizationId, kind, Object.fromEntries(slow)]),
}));

const ORG = 'org';
const rule = (over: Record<string, unknown>) => ({ project_id: null, enabled: true, regex_pattern: null, field_names: [], action: 'redact', ...over });
const custom = (name: string, regex: string, action = 'redact') => rule({ name, pattern_type: 'custom', regex_pattern: regex, action });
const builtin = (name: string) => rule({ name, pattern_type: 'builtin', action: 'mask' });

function useRules(organizationId: string, ...rules: Array<Record<string, unknown>>): void {
  state.rules[organizationId] = rules;
  void piiMaskingService.invalidateCache(organizationId);
}
const log = (message: string, metadata?: Record<string, unknown>) => ({ message, metadata }) as unknown as LogInput;

const SLOW = '(a|aa)+$';
const SLOW_TEXT = 'a'.repeat(60) + 'b';

beforeEach(() => {
  state.rules = {};
  state.told = [];
  useRules(ORG);
  vi.restoreAllMocks();
});

describe('custom rules', () => {
  /** The rules one after the other, as they were always applied. */
  const reference = (value: unknown, rules: Array<[string, string]>): unknown => {
    if (typeof value === 'string') {
      if (value.length < 6) return value;
      return rules.reduce((text, [name, source]) => text.replace(new RegExp(source, 'gi'), `[REDACTED_${name.toUpperCase()}]`), value);
    }
    if (Array.isArray(value)) return value.map((item) => reference(item, rules));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, reference(v, rules)]));
    return value;
  };

  it('give what they always gave, wherever they run', async () => {
    const sources = [
      '\\bEMP-\\d{6}\\b', 'password=\\S+', '\\b\\d{3}-\\d{2}-\\d{4}\\b', '(?:visa|amex)\\s*\\d{12,16}', '[A-Z]{2}\\d{2}[A-Z0-9]{11,30}',
      'Bearer\\s+[\\w.-]+', '\\w+@\\w+\\.\\w+', '(?<=token=)\\w+', 'user (?!admin)\\w+', '(["\'])secret\\1', '\\bcust_[a-z0-9]{8}\\b',
      '(\\w+\\.)+internal', '\\+?\\d[\\d -]{8,}\\d', 'redacted', 'x*', '\\s{3,}', 'é\\w+', '^\\w+:', '\\[.*?\\]',
    ];
    const pieces = [
      'EMP-123456', 'password=hunter2', '123-45-6789', 'visa 4111111111111111', 'IT60X0542811101000000123456', 'Bearer abc.def-1',
      'bob@example.com', 'token=abc123', 'user admin', 'user bob', '"secret"', "'secret'", 'cust_ab12cd34', 'db.eu.internal',
      '+39 02 1234 5678', 'plain words', '    ', 'État é1', 'error: [ctx]', '[REDACTED]', '\n', 'x'.repeat(40), '\u{1F600}',
    ];
    let seed = 11;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const text = (n: number) => Array.from({ length: 1 + next(n) }, () => pieces[next(pieces.length)]).join(next(2) ? ' ' : ', ');
    let onThreads = 0;
    const run = vi.spyOn(ingestRegexPool, 'run');
    for (let round = 0; round < 40; round++) {
      const rules = Array.from({ length: 1 + next(5) }, (_, i): [string, string] => [`r${i}`, sources[next(sources.length)]]);
      useRules(ORG, ...rules.map(([name, source]) => custom(name, source)));
      const logs = Array.from({ length: 25 }, () =>
        log(text(round % 5 === 0 ? 400 : 12), { a: text(3), n: 5, list: [text(2), { deep: text(4) }, 7], nested: { b: text(6), none: null } })
      );
      const expected = logs.map((l) => reference(l, rules));
      expect(await piiMaskingService.maskLogBatch(logs, ORG, 'p')).toEqual([]);
      expect(logs, JSON.stringify(rules)).toEqual(expected);
      onThreads += run.mock.calls.length;
      run.mockClear();
    }
    expect(onThreads).toBeGreaterThan(20);
    expect(state.told).toEqual([]);
  }, 60_000);

  it('hide a value they do not finish on, and nothing else', async () => {
    useRules(ORG, custom('first', 'EMP-\\d+'), custom('ends', SLOW), custom('last', 'zip \\d+'));
    const logs = [
      log('EMP-12 signed in'),
      log(SLOW_TEXT, { ok: 'EMP-34 zip 20100', body: { text: `EMP-1 ${SLOW_TEXT}`, list: ['EMP-56 x', SLOW_TEXT] } }),
      log('data'),
    ];
    const started = performance.now();
    expect(await piiMaskingService.maskLogBatch(logs, ORG, 'p')).toEqual([]);
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(logs).toEqual([
      log('[REDACTED_FIRST] signed in'),
      log('[REDACTED_ENDS]', {
        ok: '[REDACTED_FIRST] [REDACTED_LAST]',
        body: { text: '[REDACTED_ENDS]', list: ['[REDACTED_FIRST] x', '[REDACTED_ENDS]'] },
      }),
      log('data'),
    ]);
    // The value with EMP-1 is tried as it came and after the first rule.
    expect(state.told).toEqual([[ORG, 'masking', { ends: 2 }], [ORG, 'masking', { ends: 1 }]]);
  }, 15_000);

  it('do the same on spans, their bodies included', async () => {
    useRules(ORG, custom('ends', SLOW), rule({ name: 'names', pattern_type: 'field_name', field_names: ['password'] }));
    const spans: SpanMaskInput[] = [
      {
        attributes: { 'http.request.body': JSON.stringify({ password: 'x', q: SLOW_TEXT, w: 'xxxx aa' }), plain: 'nothing' },
        events: [{ attributes: { 'http.response.body': `{"password":"hunter2","cut":"${SLOW_TEXT}` } }],
      },
    ];
    expect(await piiMaskingService.maskSpanBatch(spans, ORG, 'p')).toEqual([]);
    expect(spans[0].attributes).toEqual({
      'http.request.body': JSON.stringify({ password: '[REDACTED_NAMES]', q: '[REDACTED_ENDS]', w: 'xxxx [REDACTED_ENDS]' }),
      plain: 'nothing',
    });
    expect(spans[0].events![0].attributes).toEqual({ 'http.response.body': '[REDACTED_ENDS]' });
  }, 15_000);

  it('leave the event loop and other organizations alone while they are slow', async () => {
    useRules(ORG, custom('ends', SLOW));
    useRules('other', custom('id', '(?<=id=)\\d+'), builtin('email'));
    let longest = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    const slow = Array.from({ length: 6 }, () =>
      piiMaskingService.maskLogBatch(Array.from({ length: 30 }, (_, i) => log(SLOW_TEXT + i)), ORG, 'p').catch(() => 'busy')
    );
    const waits: number[] = [];
    for (let i = 0; i < 20; i++) {
      const logs = [log(`id=${i} bob@example.com`)];
      const started = performance.now();
      await piiMaskingService.maskLogBatch(logs, 'other', 'p');
      waits.push(performance.now() - started);
      expect(logs[0].message).toBe('id=[REDACTED_ID] b***@example.com');
    }
    await Promise.all(slow);
    clearInterval(timer);
    expect(Math.max(...waits)).toBeLessThan(1_500);
    expect(longest).toBeLessThan(250);
  }, 60_000);

  it('without a thread mask nothing and let the batch be sent again', async () => {
    useRules(ORG, custom('id', '(?<=id=)\\d+'));
    vi.spyOn(ingestRegexPool, 'run').mockImplementation(async ({ values }) => ({
      outcome: 'overload', groups: [], found: values.map(() => undefined), elapsedMs: 0, waitedMs: 5_000,
    }));
    const logs = [log('id=4242')];
    await expect(piiMaskingService.maskLogBatch(logs, ORG, 'p')).rejects.toBeInstanceOf(RegexBusyError);
    await expect(piiMaskingService.maskSpanBatch([{ attributes: { a: 'id=42 x' } }], ORG, 'p')).rejects.toBeInstanceOf(RegexBusyError);
    expect(state.told).toEqual([]);
  });
});

describe('built-in rules', () => {
  it('take little time on the longest text they read on the event loop', () => {
    const near = [
      'a.', 'a', 'a@a.', 'a.a@', '1', '1.', '255.', '1-', '4111 ', '4', '(555', '+1 ', '123-45-', 'api_key', 'api_key ', 'api_key=', 'api_key= =',
      'access_token::', '= ', ' ', 'a@', '.a', '-', '%@a',
    ];
    for (const { name, pattern, needs, mainUpTo } of BUILTIN_CONTENT_RULES) {
      for (const piece of near) {
        for (const lead of ['', '@', 'a@a', 'api_key']) {
          const text = (lead + piece.repeat(mainUpTo)).slice(0, mainUpTo);
          if (needs && !text.includes(needs)) continue;
          pattern.lastIndex = 0;
          text.replace(pattern, 'x');
          const started = performance.now();
          text.replace(pattern, 'x');
          expect(performance.now() - started, `${name} on ${lead} ${piece}`).toBeLessThan(40);
        }
      }
    }
  });

  it('give the same on long texts, on a thread', async () => {
    useRules(ORG, builtin('email'), builtin('ip_address'), builtin('api_key'));
    const filler = 'com.example.app.Service.handle(Service.java:42) ';
    const logs = [log(`${filler.repeat(100)} bob@example.com from 10.1.2.3 ${filler.repeat(100)}`), log(filler.repeat(3_000))];
    const run = vi.spyOn(ingestRegexPool, 'run');
    await piiMaskingService.maskLogBatch(logs, ORG, 'p');
    expect(logs[0].message).toBe(`${filler.repeat(100)} b***@example.com from 10.1.***.*** ${filler.repeat(100)}`);
    expect(logs[1].message).toBe(filler.repeat(3_000));
    expect(run.mock.calls.every(([{ source }]) => source === BUILTIN_CONTENT_RULES[0].pattern.source || source.includes('25[0-5]') || source.includes('api'))).toBe(true);
  });
});
