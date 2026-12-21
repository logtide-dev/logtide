import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogInput } from '@logtide/shared';
import { PipelineExecutor } from '../../../modules/log-pipeline/pipeline-executor.js';
import { maskExtracted } from '../../../modules/log-pipeline/mask-extracted.js';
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

  it('redacts in doubt a value that was computed', async () => {
    useRules(builtin('email', 'mask'));
    const line = '2026-01-01 10:00:00,123 42 INFO db werkzeug: 10.0.0.1 - - [01/Jan/2026 10:00:00] "GET /a@b.com HTTP/1.1" 200 - 5 0.100 0.200';
    const { fields } = await run(line, null, [{ type: 'parser', parser: 'odoo' }]);
    expect(fields.duration_ms).toBe('[REDACTED]');
    expect(fields.http_path).toBe('/a***@b.com');
    expect(fields.http_status).toBe(200);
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
