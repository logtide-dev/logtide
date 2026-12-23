import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogInput } from '@logtide/shared';
import { CorrelationService } from '../../../modules/correlation/service.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';

const state = vi.hoisted(() => ({ rules: [] as Array<Record<string, unknown>> }));
vi.mock('../../../database/reservoir.js', () => ({ reservoir: {} }));
vi.mock('../../../database/index.js', () => ({
  db: {
    selectFrom: (table: string) => {
      const q: Record<string, unknown> = {};
      for (const m of ['selectAll', 'select', 'where', 'orderBy']) q[m] = () => q;
      q.execute = async () => (table === 'pii_masking_rules' ? state.rules : []);
      q.executeTakeFirst = async () => ({ salt: 'salt' });
      return q;
    },
  },
}));

const service = new CorrelationService();
const rule = (over: Record<string, unknown>) => ({ project_id: null, enabled: true, regex_pattern: null, field_names: [], ...over });
function useRules(...rules: Array<Record<string, unknown>>): void {
  state.rules = rules;
  piiMaskingService.invalidateCache('org');
}

/** Identifiers as ingestion will store them. */
async function stored(message: string, metadata?: Record<string, unknown>) {
  const raw = { message, metadata, service: 's', level: 'info', time: new Date(0) } as unknown as LogInput;
  const masked = structuredClone(raw);
  await piiMaskingService.maskLogBatch([masked], 'org', 'project');
  return service.extractStorableIdentifiers(raw, masked, 'org', 'project', (v) =>
    piiMaskingService.hashToken(v, 'org', 'project')
  );
}
const userRule = (action: string) => rule({ name: 'users', pattern_type: 'field_name', field_names: ['user'], action });

beforeEach(() => useRules());

describe('filterMaskedIdentifiers', () => {
  it('keeps every identifier when nothing was masked', async () => {
    expect(await stored('userId=bob', { order: 'order "7"\n' })).toEqual([
      { type: 'user_id', value: 'bob', sourceField: 'message' },
      { type: 'order_id', value: 'order "7"\n', sourceField: 'metadata.order' },
    ]);
  });

  it('drops a redacted identifier and keeps the others', async () => {
    useRules(userRule('redact'));
    expect(await stored('request_id=abcdef123456', { user: 'bob' })).toEqual([
      { type: 'request_id', value: 'abcdef123456', sourceField: 'message' },
    ]);
  });

  it('drops a value with characters JSON would escape', async () => {
    useRules(userRule('redact'));
    expect(await stored('hi', { user: 'ACME\\bob "x"' })).toEqual([]);
  });

  it('drops an email stored as identifier when the message masks it', async () => {
    useRules(rule({ name: 'email', pattern_type: 'builtin', action: 'mask' }));
    expect(await stored('hello', { user: 'bob@acme.com' })).toEqual([]);
  });

  it('links logs through the hash, never in clear', async () => {
    useRules(userRule('hash'));
    const [first] = await stored('one', { user: 'bob' });
    const [second] = await stored('two', { user: 'bob', n: 1 });
    const [other] = await stored('three', { user: 'eve' });
    expect(first.value).toMatch(/^\[HASH:[0-9a-f]{16}\]$/);
    expect(first).toEqual({ type: 'user_id', value: first.value, sourceField: 'metadata.user' });
    expect(second.value).toBe(first.value);
    expect(other.value).not.toBe(first.value);
  });

  it('drops a value hidden in one place unless the masked log gives the same identifier', async () => {
    useRules(userRule('redact'));
    expect(await stored('hello bob', { user: 'bob' })).toEqual([]);
    expect(await stored('userId=bob', { user: 'bob' })).toEqual([{ type: 'user_id', value: 'bob', sourceField: 'message' }]);
  });

  it('keeps an identifier whose characters are also in a hidden value', async () => {
    useRules(rule({ name: 'ip_address', pattern_type: 'builtin', action: 'mask' }));
    for (const line of ['userId=1 logged in from 192.168.1.10', 'userId=42 logged in from 203.0.42.9']) {
      expect((await stored(line)).map((id) => id.value)).toEqual([line.slice(7, line.indexOf(' '))]);
    }
  });

  it('is linear on a text full of unclosed labels', async () => {
    useRules(rule({ name: 'ip_address', pattern_type: 'builtin', action: 'mask' }));
    const started = performance.now();
    expect((await stored(`userId=bob 1.2.3.4 ${'[REDACTED_'.repeat(20_000)}`)).map((id) => id.value)).toEqual(['bob']);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('never stores a label, also one the client sent', async () => {
    expect(await stored('hi', { user: '[REDACTED]', order: '[REDACTED_EMAIL]', session: '[HASH:0123456789abcdef]' })).toEqual([]);
    useRules(rule({ name: 'x', pattern_type: 'custom', regex_pattern: 'user_id=\\S+', action: 'redact' }));
    expect(await stored('user_id=REDACTED_X user_id=bob')).toEqual([]);
  });

  it('stores a hashed value once per type', async () => {
    const ids = ['bob', 'bob'].map((value) => ({ type: 'user_id', value, sourceField: 'message' }));
    const out = await service.filterMaskedIdentifiers(ids, 'bob bob', '[HASH:0123456789abcdef] x', async () => '[HASH:0123456789abcdef]');
    expect(out).toHaveLength(1);
  });
});
