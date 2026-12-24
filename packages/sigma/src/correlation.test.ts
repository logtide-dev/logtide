import { describe, expect, it } from 'vitest';
import { loadRules, type SigmaEvent } from './index.js';

const FAILED = `title: Failed login
id: failed
name: failed_login
logsource: { product: any }
detection: { sel: { action: fail }, condition: sel }
`;
const OK = FAILED.replace('Failed login', 'Login').replace('id: failed', 'id: ok').replace('failed_login', 'login_ok').replace('action: fail', 'action: ok');
const correlation = (body: string, id = 'c1') => `title: Correlation ${id}\nid: ${id}\nlevel: high\ncorrelation:\n${body.replace(/^/gm, '  ')}\n`;
const BRUTE = correlation('type: event_count\nrules: [failed_login]\ngroup-by: [ip]\ntimespan: 5m\ncondition: { gte: 3 }');

const at = (seconds: number, event: SigmaEvent) => ({ time: 1_766_500_000_000 + seconds * 1000, ...event });
const fail = (s: number, ip = 'a', more: SigmaEvent = {}) => at(s, { action: 'fail', ip, ...more });
const ok = (s: number, ip = 'a', more: SigmaEvent = {}) => at(s, { action: 'ok', ip, ...more });

/** Which events made a correlation fire: position and rule. */
function fired(yaml: string[], events: SigmaEvent[], options = {}) {
  const set = loadRules(yaml);
  expect(set.problems).toEqual([]);
  const correlator = set.correlate({ time: 'time', ...options });
  const hits: string[] = [];
  events.forEach((e, i) => correlator.push(e).correlations.forEach((c) => hits.push(`${i}:${c.rule.id}`)));
  return { hits, stats: correlator.stats, set };
}

describe('event_count', () => {
  it('fires once when enough events of one group fall in the time span', () => {
    const { hits } = fired([FAILED, BRUTE], [fail(0), fail(10, 'b'), fail(20), ok(25), fail(30), fail(40), fail(50, 'b')]);
    expect(hits).toEqual(['4:c1']);
  });

  it('says who, how many and when', () => {
    const correlator = loadRules([FAILED, BRUTE]).correlate({ time: 'time' });
    correlator.push(fail(0));
    correlator.push(fail(60));
    const [hit] = correlator.push(fail(120)).correlations;
    expect(hit).toMatchObject({ rule: { id: 'c1', title: 'Correlation c1', level: 'high', type: 'event_count' }, group: { ip: 'a' }, count: 3 });
    expect(hit.to.getTime() - hit.from.getTime()).toBe(120_000);
  });

  it('does not fire for events too far apart, and fires again after a quiet time', () => {
    expect(fired([FAILED, BRUTE], [fail(0), fail(200), fail(301), fail(400)]).hits).toEqual(['3:c1']);
    expect(fired([FAILED, BRUTE], [fail(0), fail(1), fail(300)]).hits).toEqual(['2:c1']);
    expect(fired([FAILED, BRUTE], [0, 1, 2, 1000, 1001, 1002].map((s) => fail(s))).hits).toEqual(['2:c1', '5:c1']);
  });

  it('keeps all events together without group-by, and accepts gt', () => {
    const all = correlation('type: event_count\nrules: failed_login\ntimespan: 1h\ncondition: { gt: 2 }');
    expect(fired([FAILED, all], [fail(0, 'a'), fail(1, 'b'), fail(2, 'c')]).hits).toEqual(['2:c1']);
  });

  it('counts events that arrive out of order', () => {
    expect(fired([FAILED, BRUTE], [fail(100), fail(130), fail(90)]).hits).toEqual(['2:c1']);
    // 100 and 130 are in the span of 90, 500 is not
    expect(fired([FAILED, BRUTE], [fail(100), fail(500), fail(460)]).hits).toEqual([]);
    const late = fired([FAILED, BRUTE], [fail(0), fail(1), fail(1000), fail(2)]);
    expect(late.hits).toEqual([]);
    expect(late.stats.late).toBe(1);
    expect(fired([FAILED, BRUTE], [fail(0), fail(1), fail(1000), fail(2)], { maxLateMs: 3_600_000 }).hits).toEqual(['3:c1']);
  });
});

describe('value_count', () => {
  const spray = (field: string) => correlation(`type: value_count\nrules: [failed_login]\ngroup-by: [ip]\ntimespan: 5m\ncondition: { field: ${field}, gte: 3 }`);

  it('counts different values, not events', () => {
    const users = ['x', 'x', 'y', 'y', 'z'];
    expect(fired([FAILED, spray('user')], users.map((user, i) => fail(i, 'a', { user }))).hits).toEqual(['4:c1']);
    expect(fired([FAILED, spray('user')], [fail(0, 'a', { user: 'x' }), fail(1), fail(2), fail(3)]).hits).toEqual([]);
    expect(fired([FAILED, spray('user')], [fail(0, 'a', { user: 'x' }), fail(200, 'a', { user: 'y' }), fail(400, 'a', { user: 'z' })]).hits).toEqual([]);
  });

  it('counts combinations of several fields, also out of order', () => {
    const events = [fail(5, 'a', { user: 'x', host: 1 }), fail(9, 'a', { user: 'x', host: 2 }), fail(1, 'a', { user: 'y', host: 1 })];
    expect(fired([FAILED, spray('[user, host]')], events).hits).toEqual(['2:c1']);
  });

  it('stays right and quick with many repeated values', () => {
    const events = Array.from({ length: 20_000 }, (_, i) => fail(i / 1000, 'a', { user: i % 2 ? 'x' : 'y' }));
    events.push(fail(21, 'a', { user: 'z' }));
    const started = performance.now();
    expect(fired([FAILED, spray('user')], events).hits).toEqual(['20000:c1']);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('temporal', () => {
  const both = (type: string) => correlation(`type: ${type}\nrules: [failed_login, login_ok]\ngroup-by: [ip]\ntimespan: 1m`);

  it('needs every rule in the time span, in any order', () => {
    expect(fired([FAILED, OK, both('temporal')], [ok(0), fail(30), fail(100, 'b'), ok(130, 'b')]).hits).toEqual(['1:c1', '3:c1']);
    expect(fired([FAILED, OK, both('temporal')], [ok(0), fail(61), fail(62)]).hits).toEqual([]);
    expect(fired([FAILED, OK, both('temporal')], [ok(50), fail(500), fail(20)], { maxLateMs: 1e9 }).hits).toEqual(['2:c1']);
  });

  it('temporal_ordered needs them in the order of the rule', () => {
    expect(fired([FAILED, OK, both('temporal_ordered')], [ok(0), fail(30), ok(40)]).hits).toEqual(['2:c1']);
    expect(fired([FAILED, OK, both('temporal_ordered')], [ok(0), fail(30)]).hits).toEqual([]);
    // the failed login arrives last, but happened first
    expect(fired([FAILED, OK, both('temporal_ordered')], [ok(40), fail(30)]).hits).toEqual(['1:c1']);
  });

  it('finds an order that a later event of an earlier rule interrupts', () => {
    const THIRD = OK.replaceAll('ok', 'end').replace('Login', 'End').replace('login_end', 'the_end');
    const chain = correlation('type: temporal_ordered\nrules: [failed_login, login_ok, the_end]\ngroup-by: [ip]\ntimespan: 1m');
    const set = [FAILED, OK, THIRD, chain];
    expect(fired(set, [fail(0), ok(1), fail(2), at(3, { action: 'end', ip: 'a' })]).hits).toEqual(['3:c1']);
  });

  it('reads the same thing under different names with aliases', () => {
    const alias = correlation('type: temporal\nrules: [failed_login, login_ok]\ngroup-by: [who]\naliases:\n  who:\n    failed_login: src.user\n    login_ok: account\ntimespan: 1m');
    const events = [at(0, { action: 'fail', src: { user: 'bob' } }), at(1, { action: 'ok', account: 'ann' }), at(2, { action: 'ok', account: 'bob' })];
    expect(fired([FAILED, OK, alias], events).hits).toEqual(['2:c1']);
  });
});

describe('the old count() syntax', () => {
  const old = (condition: string, timeframe = '  timeframe: 5m\n') =>
    `title: Old\nid: old\nlogsource: { product: any }\ndetection:\n  sel: { action: fail }\n${timeframe}  condition: ${condition}\n`;

  it('works like a correlation', () => {
    expect(fired([old('sel | count() by ip > 2')], [fail(0), fail(1, 'b'), fail(2), fail(3)]).hits).toEqual(['3:old']);
    expect(fired([old('sel | count() >= 2')], [fail(0), fail(1, 'b')]).hits).toEqual(['1:old']);
    const events = ['x', 'x', 'y'].map((user, i) => fail(i, 'a', { user }));
    expect(fired([old('sel | count(user) by ip >= 2')], events).hits).toEqual(['2:old']);
  });

  it('is never taken for a rule that matches on one event', () => {
    const set = loadRules(old('sel | count() by ip > 2'));
    expect(set.rules).toEqual([]);
    expect(set.correlations.map((c) => c.id)).toEqual(['old']);
    expect(set.match(fail(0))).toEqual([]);
    expect(set.correlate({ time: 'time' }).push(fail(0)).matches).toEqual([]);
  });

  it('says what it does not support', () => {
    for (const [rule, code] of [
      [old('sel | count() by ip < 3'), 'aggregation'],
      [old('sel | count() > 3', ''), 'aggregation'],
      [old('sel | sum(bytes) > 3'), 'aggregation'],
      [old('sel | near other'), 'aggregation'],
    ]) {
      const set = loadRules(rule);
      expect([set.correlations.length, set.problems[0]?.code], rule).toEqual([0, code]);
    }
  });
});

describe('correlations of correlations', () => {
  const chain = correlation('type: temporal_ordered\nrules: [brute, login_ok]\ngroup-by: [ip]\ntimespan: 10m', 'c2');
  const NAMED = BRUTE.replace('level: high', 'level: high\nname: brute');

  it('a brute force and then a login', () => {
    const events = [ok(0), fail(1), fail(2), fail(3), ok(9, 'b'), ok(10)];
    expect(fired([FAILED, OK, NAMED, chain], events).hits).toEqual(['3:c1', '5:c2']);
    // in whatever order the rules are written
    expect(fired([chain, NAMED, OK, FAILED], events).hits).toEqual(['3:c1', '5:c2']);
  });

  it('refuses a circle', () => {
    const a = correlation('type: temporal\nrules: [b]\ntimespan: 1m', 'a');
    const b = correlation('type: temporal\nrules: [a]\ntimespan: 1m', 'b');
    const set = loadRules([a, b]);
    expect(set.correlations).toEqual([]);
    expect(set.problems.map((p) => [p.ruleId, p.code])).toEqual([['a', 'unknown_rule'], ['b', 'unknown_rule']]);
  });
});

describe('what push gives back', () => {
  it('leaves out the rules that only feed a correlation, unless it says generate', () => {
    const set = loadRules([FAILED, OK, BRUTE]);
    const correlator = set.correlate({ time: 'time' });
    expect(correlator.push(fail(0)).matches).toEqual([]);
    expect(correlator.push(ok(0)).matches.map((m) => m.rule.id)).toEqual(['ok']);
    expect(set.match(fail(0)).map((m) => m.rule.id)).toEqual(['failed']);
    const both = loadRules([FAILED, BRUTE.replace('type: event', 'generate: true\n  type: event')]).correlate({ time: 'time' });
    expect(both.push(fail(0)).matches.map((m) => m.rule.id)).toEqual(['failed']);
  });
});

describe('time', () => {
  const three = (times: unknown[]) => {
    const correlator = loadRules([FAILED, BRUTE]).correlate({ time: 't' });
    return { hits: times.map((t) => correlator.push({ action: 'fail', ip: 'a', t }).correlations.length), stats: correlator.stats };
  };

  it('is read as a date, a text, or a number of seconds, milliseconds, microseconds or nanoseconds', () => {
    const s = 1_766_500_000;
    expect(three([new Date(s * 1000), new Date(s * 1000 + 1).toISOString(), s]).hits).toEqual([0, 0, 1]);
    expect(three([s * 1e3, s * 1e6, String(s * 1e9)]).hits).toEqual([0, 0, 1]);
  });

  it('can come from a function', () => {
    const correlator = loadRules([FAILED, BRUTE]).correlate({ time: (e) => (e.when as { at: number }).at });
    expect([1, 2, 3].map((i) => correlator.push({ action: 'fail', ip: 'a', when: { at: 1_766_500_000 + i } }).correlations.length)).toEqual([0, 0, 1]);
  });

  it('counts events without a usable time, and one far in the future does not blind the rule', () => {
    const now = Date.now();
    const { hits, stats } = three([now, undefined, 'soon', '9999-01-01T00:00:00Z', now + 1, now + 2]);
    expect(hits).toEqual([0, 0, 0, 0, 0, 1]);
    expect(stats.untimed).toBe(3);
  });
});

describe('memory', () => {
  it('has a limit, and says when it cost something', () => {
    const many = Array.from({ length: 50 }, (_, i) => fail(i, `ip${i}`));
    const { stats } = fired([FAILED, BRUTE], many, { maxEvents: 10 });
    expect(stats.events).toBeLessThanOrEqual(10);
    expect(stats.evicted).toBe(40);
    // what the time span has passed by is no loss
    const slow = Array.from({ length: 50 }, (_, i) => fail(i * 1000, `ip${i}`));
    expect(fired([FAILED, BRUTE], slow, { maxEvents: 10 }).stats.evicted).toBe(0);
  });

  it('does not grow with one busy group', () => {
    const events = Array.from({ length: 5000 }, (_, i) => fail(i / 100));
    const { hits, stats } = fired([FAILED, BRUTE], events);
    expect(hits).toEqual(['2:c1']);
    expect(stats.events).toBeLessThan(20);
    expect(stats.evicted).toBe(0);
  });

  it('counts events that lack a group field instead of grouping them together', () => {
    const events = [0, 1, 2, 3].map((s) => at(s, { action: 'fail' }));
    const { hits, stats } = fired([FAILED, BRUTE], events);
    expect(hits).toEqual([]);
    expect(stats.ungrouped).toBe(4);
  });
});

describe('a correlation that cannot be used', () => {
  it.each([
    ['type: event_count\nrules: [nobody]\ntimespan: 5m\ncondition: { gte: 3 }', 'unknown_rule'],
    ['type: value_avg\nrules: [failed_login]\ntimespan: 5m\ncondition: { gte: 3, field: x }', 'correlation'],
    ['type: event_count\nrules: [failed_login]\ntimespan: 5m\ncondition: { lt: 3 }', 'correlation'],
    ['type: event_count\nrules: [failed_login]\ntimespan: 5m\ncondition: { gte: 3, lte: 9 }', 'correlation'],
    ['type: event_count\nrules: [failed_login]\ntimespan: 2M\ncondition: { gte: 3 }', 'correlation'],
    ['type: event_count\nrules: [failed_login]\ntimespan: 5m', 'invalid_rule'],
    ['type: event_count\nrules: [failed_login]\ncondition: { gte: 3 }', 'invalid_rule'],
    ['type: value_count\nrules: [failed_login]\ntimespan: 5m\ncondition: { gte: 3 }', 'invalid_rule'],
    ['type: event_count\nrules: []\ntimespan: 5m\ncondition: { gte: 3 }', 'invalid_rule'],
    ['type: event_count\nrules: [failed_login]\ntimespan: 5m\ncondition: { gte: 0 }', 'invalid_rule'],
  ])('%s', (body, code) => {
    const set = loadRules([FAILED, correlation(body)]);
    expect(set.correlations).toEqual([]);
    expect(set.problems.map((p) => [p.source, p.ruleId, p.code])).toEqual([[1, 'c1', code]]);
    expect(set.rules).toHaveLength(1);
  });

  it('explain says it needs more than one event', () => {
    expect(() => loadRules([FAILED, BRUTE]).explain(fail(0), 'c1')).toThrow('is a correlation');
  });
});

describe('field names of the caller', () => {
  it('are used for groups and values too', () => {
    const set = loadRules([FAILED, BRUTE], { fields: { ip: 'source.address', action: 'event.outcome' } });
    const correlator = set.correlate({ time: 'time' });
    const hits = [0, 1, 2].map((s) => correlator.push(at(s, { source: { address: 'a' }, event: { outcome: 'fail' } })).correlations);
    expect(hits[2]).toMatchObject([{ group: { ip: 'a' } }]);
  });
});
