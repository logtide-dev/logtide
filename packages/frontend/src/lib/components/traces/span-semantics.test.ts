import { describe, it, expect } from 'vitest';
import type { SpanRecord } from '$lib/api/traces';
import { spanBadges, attrText, genAiSummary } from './span-semantics';

function span(attributes: Record<string, unknown> | null): SpanRecord {
  return {
    span_id: 's',
    trace_id: 't',
    parent_span_id: null,
    service_name: 'svc',
    operation_name: 'op',
    start_time: '2026-01-01T00:00:00Z',
    end_time: '2026-01-01T00:00:01Z',
    duration_ms: 1000,
    kind: null,
    status_code: null,
    status_message: null,
    attributes,
    events: null,
    links: null,
    resource_attributes: null,
    scope_name: null,
    scope_version: null,
  };
}

describe('spanBadges', () => {
  it('keeps the database next to the two HTTP badges', () => {
    const labels = (attrs: Record<string, unknown>) => spanBadges(span(attrs)).map((b) => b.label);
    expect(labels({ 'http.method': 'GET', 'http.status_code': 200, 'db.system': 'redis' })).toEqual(['GET', '200', 'redis']);
    expect(labels({ 'http.method': 'GET', 'http.status_code': 200, 'messaging.system': 'kafka' })).toEqual(['GET', '200', 'kafka']);
    expect(labels({ 'http.method': 'GET', 'http.status_code': 200, 'cache.hit': true })).toEqual(['GET', '200']);
  });

  it('returns nothing without attributes', () => {
    expect(spanBadges(span(null))).toEqual([]);
    expect(spanBadges(span({}))).toEqual([]);
  });

  it.each([
    ['GET', 'info'],
    ['POST', 'warning'],
    ['PUT', 'warning'],
    ['PATCH', 'warning'],
    ['DELETE', 'destructive'],
    ['HEAD', 'muted'],
  ])('maps method %s to %s', (method, tone) => {
    const [b] = spanBadges(span({ 'http.request.method': method }));
    expect(b.label).toBe(method);
    expect(b.tone).toBe(tone);
  });

  it('falls back to http.method', () => {
    expect(spanBadges(span({ 'http.method': 'GET' }))[0].label).toBe('GET');
  });

  it('prefers the new method key', () => {
    expect(spanBadges(span({ 'http.request.method': 'POST', 'http.method': 'GET' }))[0].label).toBe('POST');
  });

  it.each([
    [200, 'success'],
    [301, 'info'],
    [404, 'warning'],
    [503, 'destructive'],
  ])('maps status %i to %s', (code, tone) => {
    const [b] = spanBadges(span({ 'http.response.status_code': code }));
    expect(b.label).toBe(String(code));
    expect(b.tone).toBe(tone);
  });

  it('falls back to http.status_code', () => {
    expect(spanBadges(span({ 'http.status_code': 500 }))[0].tone).toBe('destructive');
  });

  it('maps database system', () => {
    const [b] = spanBadges(span({ 'db.system.name': 'postgresql' }));
    expect(b).toMatchObject({ label: 'postgresql', tone: 'muted' });
    expect(spanBadges(span({ 'db.system': 'redis' }))[0].label).toBe('redis');
  });

  it('maps messaging system', () => {
    expect(spanBadges(span({ 'messaging.system': 'kafka' }))[0]).toMatchObject({ label: 'kafka', tone: 'muted' });
  });

  it('maps cache hit and miss', () => {
    expect(spanBadges(span({ 'cache.hit': true }))[0]).toMatchObject({ label: 'hit', tone: 'success' });
    expect(spanBadges(span({ 'cache.hit': false }))[0]).toMatchObject({ label: 'miss', tone: 'muted' });
  });

  it('maps gen_ai operation', () => {
    expect(spanBadges(span({ 'gen_ai.operation.name': 'chat' }))[0]).toMatchObject({ label: 'chat', tone: 'critical' });
  });

  it('caps at two badges in priority order, the database aside', () => {
    const badges = spanBadges(
      span({
        'gen_ai.operation.name': 'chat',
        'cache.hit': true,
        'db.system': 'redis',
        'http.response.status_code': 200,
        'http.request.method': 'GET',
      })
    );
    expect(badges.map((b) => b.label)).toEqual(['GET', '200', 'redis']);
  });

  it('skips missing tiers when capping', () => {
    const badges = spanBadges(span({ 'db.system': 'redis', 'cache.hit': true, 'gen_ai.operation.name': 'chat' }));
    expect(badges.map((b) => b.label)).toEqual(['redis', 'hit']);
  });

  it('gives every badge a title', () => {
    for (const b of spanBadges(span({ 'http.request.method': 'GET', 'http.status_code': 200 }))) {
      expect(b.title.length).toBeGreaterThan(0);
    }
  });
});

describe('attrText', () => {
  it('stringifies primitives', () => {
    expect(attrText(42)).toBe('42');
    expect(attrText(true)).toBe('true');
    expect(attrText('x')).toBe('x');
  });
  it('handles null and undefined', () => {
    expect(attrText(null)).toBe('');
    expect(attrText(undefined)).toBe('');
  });
  it('serializes arrays and objects as JSON', () => {
    expect(attrText([1, 'a'])).toBe('[1,"a"]');
    expect(attrText({ a: { b: 1 } })).toBe('{"a":{"b":1}}');
  });
  it('survives circular structures', () => {
    const o: Record<string, unknown> = {};
    o.self = o;
    expect(() => attrText(o)).not.toThrow();
  });
  it('truncates long strings to 200 chars plus three dots', () => {
    const out = attrText('a'.repeat(5000));
    expect(out).toBe('a'.repeat(200) + '...');
    expect(out).toHaveLength(203);
  });
  it('keeps a 200 char string intact', () => {
    expect(attrText('a'.repeat(200))).toBe('a'.repeat(200));
  });
});

describe('genAiSummary', () => {
  it('is null without gen_ai keys', () => {
    expect(genAiSummary(null)).toBeNull();
    expect(genAiSummary({ 'http.method': 'GET' })).toBeNull();
  });
  it('lists present rows in order', () => {
    const s = genAiSummary({
      'gen_ai.system': 'openai',
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': 'gpt-x',
      'gen_ai.response.model': 'gpt-x-2',
      'gen_ai.usage.input_tokens': 1234,
      'gen_ai.usage.output_tokens': 56,
      'gen_ai.response.finish_reasons': ['stop'],
    });
    expect(s!.rows).toEqual([
      { label: 'Provider', value: 'openai' },
      { label: 'Operation', value: 'chat' },
      { label: 'Request model', value: 'gpt-x' },
      { label: 'Response model', value: 'gpt-x-2' },
      { label: 'Input tokens', value: '1,234' },
      { label: 'Output tokens', value: '56' },
      { label: 'Finish reason', value: 'stop' },
    ]);
  });
  it('joins several finish reasons with a comma', () => {
    const s = genAiSummary({ 'gen_ai.response.finish_reasons': ['stop', 'length'] });
    expect(s!.rows).toEqual([{ label: 'Finish reason', value: 'stop, length' }]);
  });
  it('prefers provider.name over system and omits absent rows', () => {
    const s = genAiSummary({ 'gen_ai.provider.name': 'anthropic', 'gen_ai.system': 'x' });
    expect(s!.rows).toEqual([{ label: 'Provider', value: 'anthropic' }]);
  });
});

describe('spanBadges icons', () => {
  it('sets the icon for known database systems and keeps the label', () => {
    for (const attrs of [{ 'db.system': 'postgresql' }, { 'db.system.name': 'postgres' }]) {
      const [badge] = spanBadges(span(attrs));
      expect(badge.icon?.title).toBe('PostgreSQL');
      expect(badge.icon?.path).toMatch(/^[Mm]/);
      expect(badge.title).toContain('Database');
    }
  });

  it('sets the icon for known messaging systems', () => {
    const [badge] = spanBadges(span({ 'messaging.system': 'rabbitmq' }));
    expect(badge.icon?.title).toBe('RabbitMQ');
    expect(badge.label).toBe('rabbitmq');
  });

  it('sets the icon for a known Gen AI provider and keeps the operation label', () => {
    const [badge] = spanBadges(
      span({ 'gen_ai.provider.name': 'anthropic', 'gen_ai.operation.name': 'chat' })
    );
    expect(badge.icon?.title).toBe('Anthropic');
    expect(badge.label).toBe('chat');
    const [legacy] = spanBadges(span({ 'gen_ai.system': 'anthropic', 'gen_ai.operation.name': 'chat' }));
    expect(legacy.icon?.title).toBe('Anthropic');
  });

  it('sets a generic glyph, not a brand path, for a system without a licensed mark', () => {
    const [badge] = spanBadges(span({ 'db.system': 'db2' }));
    expect(badge.icon?.glyph).toBe('database');
    expect(badge.label).toBe('db2');
  });

  it('sets the new brand icons from current and legacy attributes', () => {
    expect(spanBadges(span({ 'db.system.name': 'microsoft.sql_server' }))[0].icon?.title).toBe('Microsoft SQL Server');
    expect(spanBadges(span({ 'messaging.system': 'aws_sqs' }))[0].icon?.title).toBe('Amazon SQS');
    const ai = span({ 'gen_ai.system': 'openai', 'gen_ai.operation.name': 'chat' });
    expect(spanBadges(ai)[0].icon?.title).toBe('OpenAI');
  });

  it('has no icon for an unknown db system, which keeps its text label', () => {
    const [badge] = spanBadges(span({ 'db.system': 'homegrown' }));
    expect(badge.icon).toBeUndefined();
    expect(badge.label).toBe('homegrown');
  });

  it('has no icon for a Gen AI span without a known provider', () => {
    const [badge] = spanBadges(span({ 'gen_ai.operation.name': 'chat' }));
    expect(badge.icon).toBeUndefined();
  });

  it('never sets an icon on http or cache badges', () => {
    const badges = spanBadges(span({ 'http.request.method': 'GET', 'http.response.status_code': 200, 'cache.hit': true }));
    expect(badges.every((b) => b.icon === undefined)).toBe(true);
  });
});
