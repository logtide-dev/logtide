import { describe, it, expect } from 'vitest';
import { expandGrok, readGrokFields } from '../../../../modules/log-pipeline/parsers/grok-engine.js';

/** What the pool and the executor do with a pattern, on trusted patterns only. */
function matchGrok(pattern: string, input: string): Record<string, unknown> | null {
  const { source, fields } = expandGrok(pattern);
  const match = new RegExp(source).exec(input);
  return match ? readGrokFields(fields, match.groups ?? {}) : null;
}

describe('expandGrok', () => {
  it('expands a pattern with built-in WORD', () => {
    const { source, fields } = expandGrok('%{WORD:method} %{URIPATH:path}');
    expect(new RegExp(source).test('GET /api')).toBe(true);
    expect(fields.map((f) => f.name)).toEqual(['method', 'path']);
  });

  it('throws for unknown pattern name', () => {
    expect(() => expandGrok('%{UNKNOWN_PATTERN:field}')).toThrow('Unknown grok pattern');
  });
});

describe('readGrokFields', () => {
  it('extracts named fields from a line', () => {
    const result = matchGrok('%{IPV4:client_ip} %{WORD:method}', '10.0.0.1 GET');
    expect(result).toEqual({ client_ip: '10.0.0.1', method: 'GET' });
  });

  it('coerces :int type to number', () => {
    const result = matchGrok('%{POSINT:status:int} %{WORD:method}', '200 GET');
    expect(result?.status).toBe(200);
    expect(typeof result?.status).toBe('number');
  });

  it('coerces :float type to number', () => {
    const result = matchGrok('%{NUMBER:latency:float}ms', '1.23ms');
    expect(result?.latency).toBeCloseTo(1.23);
  });

  it('returns null when pattern does not match', () => {
    expect(matchGrok('%{IPV4:ip}', 'not-an-ip')).toBeNull();
  });

  it('supports non-capturing %{PATTERN} without field name', () => {
    const result = matchGrok('%{IPV4} %{WORD:method}', '10.0.0.1 POST');
    expect(result).toEqual({ method: 'POST' });
  });

  it('handles a realistic nginx-like grok pattern', () => {
    const pattern = '%{IPV4:client_ip} - %{NOTSPACE:user} \\[%{DATA:timestamp}\\] "%{WORD:method} %{NOTSPACE:path} HTTP/%{NUMBER:http_version}"  %{POSINT:status:int}';
    const line = '192.168.0.1 - alice [01/Jan/2024:00:00:00 +0000] "GET /api HTTP/1.1"  200';
    const result = matchGrok(pattern, line);
    expect(result?.client_ip).toBe('192.168.0.1');
    expect(result?.method).toBe('GET');
    expect(result?.status).toBe(200);
  });
});
