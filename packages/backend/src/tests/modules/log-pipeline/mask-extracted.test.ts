import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogInput } from '@logtide/shared';
import { PipelineExecutor } from '../../../modules/log-pipeline/pipeline-executor.js';
import { maskExtracted, maskExtractedBatch } from '../../../modules/log-pipeline/mask-extracted.js';
import { grokPool } from '../../../modules/log-pipeline/grok-pool.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import type { LogForPipeline, PipelineStep } from '../../../modules/log-pipeline/types.js';

const state = vi.hoisted(() => ({ rules: [] as Array<Record<string, unknown>>, fail: false }));
vi.mock('../../../database/index.js', () => {
  const query = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ['selectAll', 'select', 'where', 'orderBy']) q[m] = () => q;
    q.execute = async () => {
      if (state.fail) throw new Error('db down');
      return table === 'pii_masking_rules' ? state.rules : [];
    };
    q.executeTakeFirst = async () => ({ salt: 'salt' });
    return q;
  };
  return { db: { selectFrom: query } };
});

const LONDON = { country: 'United Kingdom', countryCode: 'GB', city: 'London', latitude: 51.5, longitude: -0.12 };
vi.mock('../../../modules/siem/geolite2-service.js', () => ({
  geoLite2Service: { lookup: (ip: string) => (ip === '81.2.69.160' ? { ip, ...LONDON } : null) },
}));

const ORG = 'org';
const PROJECT = 'project';
type Action = 'redact' | 'mask' | 'hash';
const rule = (over: Record<string, unknown>) => ({ project_id: null, enabled: true, regex_pattern: null, field_names: [], ...over });
const content = (name: string, regex: string, action: Action = 'redact') =>
  rule({ name, pattern_type: 'custom', regex_pattern: regex, action });
const field = (name: string, names: string[], action: Action = 'redact') =>
  rule({ name, pattern_type: 'field_name', field_names: names, action });
const builtin = (name: string, action: Action) => rule({ name, pattern_type: 'builtin', action });

function useRules(...rules: Array<Record<string, unknown>>): void {
  state.rules = rules;
  piiMaskingService.invalidateCache(ORG);
}

/** Runs the steps on the clear log, masks the log, then the fields: as ingestion does. */
async function run(message: string, metadata: Record<string, unknown> | null, steps: PipelineStep[]) {
  const raw: LogForPipeline = { id: '1', time: new Date(0), message, metadata };
  const { logs, failures } = await PipelineExecutor.executeBatch([raw], steps, { organizationId: ORG });
  expect(failures).toEqual([]);
  const masked = structuredClone({ message, metadata });
  expect(await piiMaskingService.maskLogBatch([masked as unknown as LogInput], ORG, PROJECT)).toEqual([]);
  const before = structuredClone(logs[0]);
  const fields = await maskExtracted({ raw, masked, result: logs[0], steps, organizationId: ORG, projectId: PROJECT });
  expect(logs[0]).toEqual(before); // the unmasked result is left alone
  return { fields, masked, merged: logs[0].merged };
}
const grok = (pattern: string, source?: string): PipelineStep => ({ type: 'grok', pattern, ...(source ? { source } : {}) });
const json: PipelineStep = { type: 'parser', parser: 'json' };
const logfmt: PipelineStep = { type: 'parser', parser: 'logfmt' };
const PASSWORD = content('pw', 'password=\\S+');

beforeEach(() => {
  state.fail = false;
  useRules();
});

describe('maskExtracted, fields from the message', () => {
  it('redacts a value the message no longer shows', async () => {
    useRules(PASSWORD);
    const { fields } = await run('login password=hunter2 status 200 took 150ms', null, [
      grok('password=%{NOTSPACE:pwd} status %{INT:http_status:int} took %{INT:ms:int}ms'),
    ]);
    expect(fields).toEqual({ pwd: '[REDACTED]', http_status: 200, ms: 150 });
  });

  it('redacts a hidden number and any part of a hidden value', async () => {
    useRules(content('pin', 'pin=\\S+'));
    const { fields } = await run('pin=0042-77 ok', null, [grok('pin=%{NUMBER:pin:int}-%{INT:tail:int} %{WORD:word}')]);
    expect(fields).toEqual({ pin: '[REDACTED]', tail: '[REDACTED]', word: 'ok' });
  });

  it('redacts a value that is hidden in one place and shown in another', async () => {
    useRules(PASSWORD);
    const { fields } = await run('user bob password=bob', null, [grok('password=%{WORD:pwd}')]);
    expect(fields.pwd).toBe('[REDACTED]');
  });

  it('is not fooled by a value that is part of a label or of a hash', async () => {
    useRules(content('ed', 'password=\\S+'));
    expect((await run('password=REDACTED x', null, [grok('password=%{WORD:pwd}')])).fields.pwd).toBe('[REDACTED]');
    expect((await run('password=ED x', null, [grok('password=%{WORD:pwd}')])).fields.pwd).toBe('[REDACTED]');
    useRules(content('h', 'password=\\S+', 'hash'));
    for (const digit of '0123456789abcdef') {
      expect((await run(`password=${digit}`, null, [grok('password=%{WORD:pwd}')])).fields.pwd).toBe('[REDACTED]');
    }
  });

  it('redacts a computed value unless the masked text gives it too', async () => {
    useRules(builtin('email', 'mask'));
    const line = '2026-01-01 10:00:00,123 42 INFO db werkzeug: 10.0.0.1 - - [01/Jan/2026 10:00:00] "GET /a@b.com HTTP/1.1" 200 - 5 0.100 0.200';
    const { fields } = await run(line, null, [{ type: 'parser', parser: 'odoo' }]);
    expect(fields.duration_ms).toBe(300);
    expect(fields.level).toBe('info');
    expect(fields.http_path).toBe('/a***@b.com');
    expect(fields.http_status).toBe(200);
    // Now the times are hidden, and 300 is shown somewhere else.
    useRules(content('times', '5 0\\.100 0\\.200'));
    const hidden = await run(line.replace('42 INFO', '300 INFO'), null, [{ type: 'parser', parser: 'odoo' }]);
    expect(hidden.fields).toMatchObject({ pid: 300, duration_ms: '[REDACTED]' });
  });

  it('keeps a masked value that the message shows too, and a label', async () => {
    useRules(builtin('email', 'mask'), field('user', ['user'], 'hash'));
    const { fields } = await run('mail bob@acme.com user bob', null, [grok('mail %{NOTSPACE:mail} user %{WORD:user}')]);
    expect(fields.mail).toBe('b***@acme.com');
    expect(fields.user).toMatch(/^\[HASH:[0-9a-f]{16}\]$/);
  });

  it('redacts a field masked only in part by its own content', async () => {
    useRules(content('pw', 'password=.*'), builtin('email', 'mask'));
    const { fields } = await run('password=hunter2 bob@acme.com', null, [grok('password=%{GREEDYDATA:rest}')]);
    expect(fields.rest).toBe('[REDACTED]');
  });

  it('masks by field name when the message is unchanged', async () => {
    useRules(field('creds', ['password']));
    const { fields } = await run('password hunter2 id 7', null, [grok('password %{WORD:password} id %{INT:id:int}')]);
    expect(fields).toEqual({ password: '[REDACTED_CREDS]', id: 7 });
  });

  it('gives back the same fields without active rules', async () => {
    const { fields, merged } = await run('{"password":"hunter2","n":{"a":[1,null]}}', null, [json]);
    expect(fields).toEqual(merged);
  });
});

describe('maskExtracted, JSON and logfmt', () => {
  it('checks every leaf', async () => {
    useRules(PASSWORD);
    const message = JSON.stringify({ q: 'password=hunter2 .', n: { list: ['password=x1 .', 'ok', 5, null, true] }, stack: 'Error: "x"\n at y' });
    const { fields } = await run(message, null, [json]);
    expect(fields).toEqual({
      q: '[REDACTED_PW] .',
      n: { list: ['[REDACTED_PW] .', 'ok', 5, null, true] },
      stack: 'Error: "x"\n at y',
    });
  });

  it('drops a key that carries a hidden value', async () => {
    useRules(content('tok', 'token \\S+'));
    const { fields } = await run('token hunter=yes a=1 b=2', null, [logfmt]);
    expect(fields).toEqual({ a: '1', b: '2' });
    useRules(builtin('email', 'redact'));
    const nested = await run('{"seen":{"bob@acme.com":1,"n":2}}', null, [json]);
    expect(nested.fields).toEqual({ seen: { n: 2 } });
  });

  it('replaces a whole object under a masked name', async () => {
    useRules(field('creds', ['auth']), builtin('email', 'mask'));
    const { fields } = await run('{"auth":{"k":"v"},"m":"bob@acme.com"}', null, [json]);
    expect(fields).toEqual({ auth: '[REDACTED_CREDS]', m: 'b***@acme.com' });
  });

  it('survives keys that name prototypes', async () => {
    useRules(PASSWORD);
    const { fields } = await run('{"constructor":"c","n":{"__proto__":{"polluted":1},"toString":"t"},"q":"password=x"}', null, [json]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(fields)).toContain('constructor');
  });

  it('stays quick on a large message with many fields', async () => {
    useRules(PASSWORD);
    const message = JSON.stringify({ p: 'password=hunter2 ', ...Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`k${i}`, `value-${i}`])) });
    const started = performance.now();
    const { fields } = await run(message, null, [json]);
    expect(performance.now() - started).toBeLessThan(3000);
    expect(JSON.stringify(fields)).not.toContain('hunter2');
  }, 20_000);
});

describe('maskExtracted, provenance through steps', () => {
  it('checks a field against the metadata key it comes from', async () => {
    useRules(field('raw', ['raw']));
    const { fields } = await run('v=clear', { raw: 'v=secret1' }, [grok('v=%{WORD:v}', 'raw')]);
    expect(fields.v).toBe('[REDACTED]');
  });

  it('uses the message when the configured source was missing', async () => {
    useRules(field('raw', ['raw']), PASSWORD);
    const { fields } = await run('v=clear password=abc', null, [grok('v=%{WORD:v} password=%{WORD:p}', 'raw')]);
    expect(fields).toEqual({ v: 'clear', p: '[REDACTED]' });
  });

  it('follows a chain up to the message', async () => {
    useRules(PASSWORD);
    const { fields } = await run('req [password=hunter2 id=7]', null, [
      grok('\\[(?:password=)%{DATA:inner}\\]'),
      grok('^%{WORD:first} id=%{INT:id:int}', 'inner'),
      grok('^%{WORD:again}', 'first'),
    ]);
    expect(fields).toEqual({ inner: '[REDACTED]', first: '[REDACTED]', again: '[REDACTED]', id: '[REDACTED]' });
  });

  it('hides what comes from a field hidden by its name', async () => {
    useRules(field('creds', ['password']));
    const { fields } = await run('password hunter2', null, [
      grok('password %{WORD:password}'),
      grok('%{WORD:copy}', 'password'),
    ]);
    expect(fields).toEqual({ password: '[REDACTED_CREDS]', copy: '[REDACTED]' });
  });
});

describe('maskExtracted, geoip', () => {
  const geo = (over = {}): PipelineStep => ({ type: 'geoip', field: 'client_ip', target: 'geo', ...over });
  const place = { geo_country: 'United Kingdom', geo_country_code: 'GB', geo_city: 'London', geo_label: 'London, United Kingdom' };

  it.each([
    ['redact', '[REDACTED_IPS]'],
    ['hash', expect.stringMatching(/^\[HASH:/)],
  ] as Array<[Action, unknown]>)('leaves no address but keeps the place, rule on the name (%s)', async (action, shown) => {
    useRules(field('ips', ['client_ip'], action));
    const received = await run('hello', { client_ip: '81.2.69.160' }, [geo()]);
    expect(JSON.stringify(received.fields)).not.toContain('81.2.69.160');
    expect(received.fields).toMatchObject({ ...place, geo: { ...LONDON, ip: shown } });

    // Extracted by grok: the message shows the address, the fields do not.
    const extracted = await run('from 81.2.69.160', null, [grok('from %{IPV4:client_ip}'), geo()]);
    expect(JSON.stringify(extracted.fields)).not.toContain('81.2.69.160');
    expect(extracted.fields).toMatchObject({ ...place, client_ip: shown, geo: { ip: shown } });
  });

  it('follows a rule on the content of the message', async () => {
    useRules(content('from', 'from \\S+'));
    const { fields } = await run('from 81.2.69.160', null, [grok('from %{IPV4:client_ip}'), geo()]);
    expect(fields).toMatchObject({ ...place, client_ip: '[REDACTED]', geo: { ip: '[REDACTED]', city: 'London' } });
  });

  it('masks the address with a rule on addresses', async () => {
    useRules(builtin('ip_address', 'mask'));
    const { fields } = await run('hello', { client_ip: '81.2.69.160' }, [geo()]);
    expect(fields).toMatchObject({ ...place, geo: { ip: '81.2.***.***' } });
  });

  it('builds the hit again from the masked host and role', async () => {
    const hit = geo({ hit: { roleField: 'role' } });
    const metadata = { client_ip: '81.2.69.160', http_host: 'Secret.acme.com', role: 'agent' };
    useRules(field('host', ['http_host']));
    expect((await run('x', metadata, [hit])).fields.geo_hit).toBe('London, United Kingdom → [REDACTED_HOST] - agent');
    useRules(field('role', ['role']));
    expect((await run('x', metadata, [hit])).fields.geo_hit).toBe('London, United Kingdom → secret.acme.com - [REDACTED_ROLE]');
    useRules(content('from', 'to \\S+'));
    const extracted = await run('to secret.acme.com', { client_ip: '81.2.69.160' }, [grok('to %{NOTSPACE:http_host}'), hit]);
    expect(extracted.fields.geo_hit).toBe('London, United Kingdom → [REDACTED]');
  });

  it('keeps applying the rules on the name and content of the hit', async () => {
    const metadata = { client_ip: '81.2.69.160', http_host: 'SECRET.acme.com:443' };
    useRules(field('hit', ['geo_hit']));
    expect((await run('x', metadata, [geo({ hit: {} })])).fields.geo_hit).toBe('[REDACTED_HIT]');
    useRules(content('end', 'secret\\.acme\\.com$'));
    expect((await run('x', metadata, [geo({ hit: {} })])).fields.geo_hit).not.toContain('secret');
  });
});

describe('masking service helpers', () => {
  it('fails instead of returning fields that were not masked', async () => {
    useRules(PASSWORD);
    state.fail = true;
    await expect(piiMaskingService.maskFields({ a: 1 }, ORG, PROJECT)).rejects.toThrow();
    await expect(piiMaskingService.hasActiveRules(ORG, PROJECT)).rejects.toThrow();
  });

  it('masks a copy', async () => {
    useRules(field('creds', ['password']));
    const fields = { password: 'x', n: { password: 'y' } };
    expect(await piiMaskingService.maskFields(fields, ORG, PROJECT)).toEqual({ password: '[REDACTED_CREDS]', n: { password: '[REDACTED_CREDS]' } });
    expect(fields).toEqual({ password: 'x', n: { password: 'y' } });
  });

  it('makes hash tokens only when a rule uses them', async () => {
    useRules(PASSWORD);
    expect(await piiMaskingService.hasActiveRules(ORG, PROJECT)).toBe(true);
    expect(await piiMaskingService.hashToken('bob', ORG, PROJECT)).toBeNull();
    useRules(field('user', ['user'], 'hash'));
    const { user } = await piiMaskingService.maskFields({ user: 'bob' }, ORG, PROJECT);
    expect(await piiMaskingService.hashToken('bob', ORG, PROJECT)).toBe(user);
    useRules();
    expect(await piiMaskingService.hasActiveRules(ORG, PROJECT)).toBe(false);
  });
});

describe('maskExtracted, harmless values next to a hidden one', () => {
  const IP = builtin('ip_address', 'mask');
  const syslog: PipelineStep = { type: 'parser', parser: 'syslog' };
  const nginx: PipelineStep = { type: 'parser', parser: 'nginx' };
  const odoo: PipelineStep = { type: 'parser', parser: 'odoo' };
  const lineGrok = grok('%{IPV4:ip} %{WORD:m} %{NOTSPACE:p} %{INT:status:int} %{INT:ms:int}');

  /** Name of the changed fields and what they became. */
  const lost = ({ fields, merged }: Awaited<ReturnType<typeof run>>) =>
    Object.fromEntries(Object.keys(merged).filter((k) => JSON.stringify(merged[k]) !== JSON.stringify(fields[k])).map((k) => [k, fields[k]]));

  it.each<[string, PipelineStep, Record<string, unknown>]>([
    ['192.168.1.10 - - [21/Dec/2026:10:00:00 +0000] "GET /api/users HTTP/1.1" 200 512 "-" "curl/8.0"', nginx, { client_ip: '192.168.***.***' }],
    ['10.0.0.200 - - [21/Dec/2026:10:00:00 +0000] "GET /api HTTP/2.0" 200 0 "-" "curl/8.0"', nginx, { client_ip: '10.0.***.***' }],
    ['192.168.1.10 GET /x 200 10', lineGrok, { ip: '192.168.***.***' }],
    ['{"client_ip":"192.168.1.10","http":"1.1","status":200,"user_id":1,"retries":0}', json, { client_ip: '192.168.***.***' }],
    ['{"ip":"203.0.113.7","city":"Forl\\u00ec","msg":"ok"}', json, { ip: '203.0.***.***' }],
    ['{"ip":"203.0.113.7","path":"\\/api\\/users","msg":"ok"}', json, { ip: '203.0.***.***' }],
    ['level=info ip=192.168.1.10 user_id=1 attempt=1 took=10', logfmt, { ip: '192.168.***.***' }],
    ['Dec 21 10:00:00 web1 sshd[22]: Failed password for root from 203.0.113.22 port 22', syslog, { syslog_message: 'Failed password for root from 203.0.***.*** port 22' }],
    ['<165>1 2026-12-21T10:00:00Z web1 app 22 - - login from 203.0.113.22', syslog, { syslog_message: 'login from 203.0.***.***' }],
    [
      '2026-12-21 10:00:00,123 42 INFO db werkzeug: 203.0.113.7 - - [21/Dec/2026 10:00:00] "GET /web HTTP/1.1" 200 - 5 0.100 0.200',
      odoo,
      { client_ip: '203.0.***.***', message: '203.0.***.*** - - [21/Dec/2026 10:00:00] "GET /web HTTP/1.1" 200 - 5 0.100 0.200' },
    ],
  ])('%s', async (message, step, expected) => {
    useRules(IP);
    expect(lost(await run(message, null, [step]))).toEqual(expected);
  });

  it('logfmt with an email, a key or a password', async () => {
    useRules(builtin('email', 'mask'));
    expect(lost(await run('level=info user=bob email=bob@acme.com status=200', null, [logfmt]))).toEqual({ email: 'b***@acme.com' });
    useRules(builtin('api_key', 'redact'));
    expect(lost(await run('level=info key=home api_key=ABCDEFGHIJKLMNOPQRSTUVWX status=200', null, [logfmt]))).toEqual({ api_key: undefined });
    useRules(PASSWORD);
    expect(lost(await run('d=5 level=info password=hunter2 status=200', null, [logfmt]))).toEqual({ password: undefined });
  });

  it('never loses one on generated nginx and JSON lines, parser or grok', async () => {
    useRules(IP);
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const nginxGrok = grok(
      '%{IPV4:client_ip} - - \\[%{HTTPDATE:timestamp}\\] "%{METHOD:http_method} %{NOTSPACE:http_path} HTTP/%{NUMBER:http_version}" %{INT:http_status:int} %{INT:response_bytes:int}'
    );
    const kinds: Array<[boolean, PipelineStep]> = [[true, nginx], [true, nginxGrok], [false, json]];
    for (const [isNginx, step] of kinds) {
      const raws: LogForPipeline[] = Array.from({ length: 1000 }, (_, i) => {
        const ip = [`${1 + rnd(222)}.${rnd(256)}.${rnd(256)}.${rnd(256)}`, `192.168.1.${1 + rnd(254)}`, `10.0.0.${1 + rnd(254)}`][i % 3];
        const status = [200, 200, 200, 304, 404, 500][rnd(6)];
        const message = isNginx
          ? `${ip} - - [21/Dec/2026:${10 + rnd(12)}:${10 + rnd(49)}:${10 + rnd(49)} +0000] "GET /api/users/${rnd(500)} HTTP/1.1" ${status} ${rnd(20000)} "-" "Mozilla/5.0"`
          : JSON.stringify({ level: 'info', client_ip: ip, status, bytes: rnd(20000), user_id: 1 + rnd(500), duration_ms: rnd(300), retries: rnd(3) });
        return { id: String(i), time: new Date(0), message, metadata: null };
      });
      const { batch, fields, failures } = await runBatch(raws, [step]);
      expect(failures).toEqual([]);
      const losing = batch.logs.filter(({ merged }, i) => {
        expect(fields[i].client_ip).toMatch(/\*\*\*$/);
        expect(Object.keys(merged).length).toBeGreaterThan(6);
        return Object.keys(merged).some((k) => k !== 'client_ip' && merged[k] !== fields[i][k]);
      });
      expect(losing.length).toBe(0);
    }
  }, 30_000);
});

/** A whole batch, as ingestion will call it. */
async function runBatch(raws: LogForPipeline[], steps: PipelineStep[], pipelineId?: string) {
  const batch = await PipelineExecutor.executeBatch(raws, steps, { organizationId: ORG, pipelineId });
  const ruleSet = await piiMaskingService.getRuleSet(ORG, PROJECT);
  const masked = raws.map(({ message, metadata }) => structuredClone({ message, metadata }));
  expect(await piiMaskingService.maskLogBatch(masked as unknown as LogInput[], ORG, PROJECT, ruleSet)).toEqual([]);
  const logs = raws.map((raw, i) => ({ raw, masked: masked[i] }));
  return { batch, logs, ruleSet, ...(await maskExtractedBatch({ batch, logs, ruleSet })) };
}
const entry = (message: string, metadata: Record<string, unknown> | null = null): LogForPipeline => ({ id: '', time: new Date(0), message, metadata });

describe('maskExtracted, the same value written in another way', () => {
  it('hides a number whose notation is hidden, wherever its value is shown', async () => {
    useRules(content('pin', 'pin=\\S+'));
    expect((await run('pin=1e3 total 1000', null, [grok('pin=%{NUMBER:pin:float}')])).fields).toEqual({ pin: '[REDACTED]' });
    useRules(content('pin', '(?:1e3|\\\\u0031234)'));
    const { fields } = await run('{"pin":"\\u0031234","build":"1234","n":"1e3","list":["\\u0031234"]}', null, [json]);
    expect(fields).toEqual({ pin: '[REDACTED_PIN]', build: '1234', n: '[REDACTED_PIN]', list: ['[REDACTED_PIN]'] });
  });

  it('checks JSON that masking broke next to the names', async () => {
    useRules(content('pin', '"pin":\\S+?,'));
    const { fields } = await run('{"pin":1e3,"total":1000,"s":"a\\nb","l":[1000]}', null, [json]);
    expect(fields).toEqual({ total: 1000, s: 'a\nb', l: ['[REDACTED]'] });
  });

  it('copes with brackets in the name of a rule', async () => {
    useRules(content('a]b[c', 'pw=\\S+'));
    const { fields, masked } = await run('pw=X] a=1', null, [grok('pw=%{NOTSPACE:p}')]);
    expect(masked.message).toBe('[REDACTED_ABC] a=1');
    expect(fields.p).toBe('[REDACTED]');
  });

  it('keeps the visible part of a hidden name when its value is a label', async () => {
    useRules(content('who', 'bob_'), builtin('email', 'redact'));
    const { fields } = await run('bob_mail=bob@acme.com bob_n=1 a=1', null, [logfmt]);
    expect(fields).toEqual({ mail: '[REDACTED_EMAIL]', a: '1' });
  });
});

describe('maskExtractedBatch', () => {
  afterEach(() => vi.restoreAllMocks());
  const words = grok('^%{IPV4:ip} %{INT:n:int}');

  it('gives fields in the order of the batch and skips logs that were rejected', async () => {
    useRules(builtin('ip_address', 'mask'));
    const { batch, logs, ruleSet } = await runBatch([entry('10.0.0.1 1'), entry('x'), entry('10.0.0.2 2')], [words]);
    const { fields } = await maskExtractedBatch({ batch, ruleSet, logs: [{ ...logs[0], masked: null }, logs[1], logs[2]] });
    expect(fields).toEqual([{}, {}, { ip: '10.0.***.***', n: 2 }]);
  });

  it('uses the given rules even when they change in between', async () => {
    useRules(PASSWORD);
    const { batch, logs, ruleSet } = await runBatch([entry('password=hunter2 x')], [grok('password=%{WORD:pwd}')]);
    useRules();
    expect((await maskExtractedBatch({ batch, logs, ruleSet })).fields).toEqual([{ pwd: '[REDACTED]' }]);
  });

  it('stays in the budget of the batch and falls back to the check on occurrences', async () => {
    useRules(builtin('ip_address', 'mask'));
    const run = vi.spyOn(grokPool, 'run');
    const { batch, logs, ruleSet } = await runBatch([entry('10.0.0.1 1'), entry('10.0.0.2 77')], [words], 'p1');
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0].budgetMs).toBeLessThan(run.mock.calls[0][0].budgetMs);

    batch.run.usedMs = 1000;
    const { fields, failures } = await maskExtractedBatch({ batch, logs, ruleSet });
    expect(run).toHaveBeenCalledTimes(2);
    expect(fields).toEqual([{ ip: '10.0.***.***', n: '[REDACTED]' }, { ip: '10.0.***.***', n: 77 }]);
    expect(failures).toEqual([{ stepIndex: 0, reason: 'timeout', count: 1, message: expect.any(String) }]);
  });

  it('drops only the fields of the step whose masking fails', async () => {
    useRules(builtin('ip_address', 'mask'));
    const { batch, logs, ruleSet } = await runBatch([entry('a=1 b=2 10.0.0.1'), entry('a=3 b=4 10.0.0.1')], [grok('a=%{INT:x}'), logfmt]);
    const real = piiMaskingService.applyRules.bind(piiMaskingService);
    vi.spyOn(piiMaskingService, 'applyRules').mockImplementation((rules, f, masking) => {
      if (f.x === '1') throw new Error('no');
      return real(rules, f, masking);
    });
    const { fields, failures } = await maskExtractedBatch({ batch, logs, ruleSet });
    expect(fields).toEqual([{ a: '1', b: '2' }, { x: '3', a: '3', b: '4' }]);
    expect(failures).toMatchObject([{ stepIndex: 0, reason: 'error', count: 1 }]);
  });

  it('reports a log with more fields than it can check, and loses none it can parse again', async () => {
    useRules(builtin('ip_address', 'mask'));
    const many = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field_name_${i}`, `value-${i}`]));
    const good = await runBatch([entry(JSON.stringify({ ip: '203.0.113.77', ...many, stack: 'x'.repeat(20_000) }))], [json]);
    expect(good.failures).toEqual([]);
    expect(good.fields[0]).toEqual({ ip: '203.0.***.***', ...many, stack: 'x'.repeat(20_000) });

    useRules(content('open', '^\\{')); // no longer JSON
    const broken = await runBatch([entry(JSON.stringify({ ...many, stack: 'x'.repeat(200_000) }))], [json]);
    expect(broken.failures).toMatchObject([{ stepIndex: 0, reason: 'error', count: 1 }]);
  });

  it('gives the event loop back', async () => {
    useRules(builtin('ip_address', 'mask'));
    const raws = Array.from({ length: 1000 }, (_, i) => entry(JSON.stringify({ ip: '10.0.0.1', i, s: 'x'.repeat(500) })));
    const { batch, logs, ruleSet } = await runBatch(raws, [json]);
    let last = performance.now();
    let worst = 0;
    const timer = setInterval(() => {
      worst = Math.max(worst, performance.now() - last);
      last = performance.now();
    }, 1);
    await maskExtractedBatch({ batch, logs, ruleSet });
    clearInterval(timer);
    expect(worst).toBeGreaterThan(0);
    expect(worst).toBeLessThan(50);
  });

  it('is linear on a text full of unclosed labels', async () => {
    useRules(builtin('ip_address', 'mask'));
    const evil = '[REDACTED_'.repeat(20_000);
    const { batch, logs, ruleSet } = await runBatch([entry(`a=1 ip=1.2.3.4 b=${evil}`)], [logfmt, grok('ip=%{IPV4:x} b=%{NOTSPACE:y}')]);
    const started = performance.now();
    const { fields } = await maskExtractedBatch({ batch, logs, ruleSet });
    expect(performance.now() - started).toBeLessThan(500);
    expect(fields[0]).toMatchObject({ a: '1', b: evil, x: '1.2.***.***', y: evil });
  });
});

describe('untouchedRanges', () => {
  it('agrees with a character by character count', async () => {
    const steps = ['a+', 'b?c', 'ED', '\\[R', 'x*', 'd|e'];
    let seed = 3;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 300; round++) {
      const picked = [0, 1, 2].map(() => steps[rnd(steps.length)]);
      useRules(...picked.map((regex, i) => content(`r${i}`, regex, 'redact')));
      const text = Array.from({ length: 6 + rnd(30) }, () => 'abcdex .'[rnd(8)]).join('');
      let chars = [...text].map((c, i) => ({ c, i }));
      picked.forEach((regex, n) => {
        const now = chars.map((x) => x.c).join('');
        const next: typeof chars = [];
        let at = 0;
        for (const m of now.matchAll(new RegExp(regex, 'gi'))) {
          next.push(...chars.slice(at, m.index), ...[...`[REDACTED_R${n}]`].map((c) => ({ c, i: -1 })));
          at = m.index + m[0].length;
        }
        chars = [...next, ...chars.slice(at)];
      });
      const ruleSet = await piiMaskingService.getRuleSet(ORG, PROJECT);
      const ranges = piiMaskingService.untouchedRanges(ruleSet, text, chars.map((x) => x.c).join(''), piiMaskingService.startRun(ORG));
      const kept = (ranges ?? []).flatMap(([from, to]) => Array.from({ length: to - from }, (_, k) => from + k));
      expect(ranges).not.toBeNull();
      expect(kept).toEqual(chars.filter((x) => x.i >= 0).map((x) => x.i));
    }
    const ruleSet = await piiMaskingService.getRuleSet(ORG, PROJECT);
    expect(piiMaskingService.untouchedRanges(ruleSet, 'something', '[REDACTED]', piiMaskingService.startRun(ORG))).toBeNull();
  });
});
