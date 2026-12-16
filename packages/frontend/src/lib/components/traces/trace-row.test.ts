import { describe, it, expect } from 'vitest';
import { TRACE_ROW_HEIGHT, parseHttpMethod, methodBadgeFor, durationBarPercent, startLabel } from './trace-row';

describe('TRACE_ROW_HEIGHT', () => {
  it('is 36px, as the logs table', () => {
    expect(TRACE_ROW_HEIGHT).toBe(36);
  });
});

describe('parseHttpMethod', () => {
  it('splits a method from its path', () => {
    expect(parseHttpMethod('POST /api/checkout')).toEqual({ method: 'POST', path: '/api/checkout' });
    expect(parseHttpMethod('DELETE /a b')).toEqual({ method: 'DELETE', path: '/a b' });
  });

  it('knows the seven methods', () => {
    for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      expect(parseHttpMethod(`${m} /x`)?.method).toBe(m);
    }
  });

  it('gives null without a path, for other operations and for null', () => {
    expect(parseHttpMethod('GET')).toBeNull();
    expect(parseHttpMethod('job run')).toBeNull();
    expect(parseHttpMethod('GETTER /x')).toBeNull();
    expect(parseHttpMethod('get /x')).toBeNull();
    expect(parseHttpMethod(null)).toBeNull();
  });
});

describe('methodBadgeFor', () => {
  it('takes label and tone from the span method rules', () => {
    expect(methodBadgeFor('GET')).toMatchObject({ label: 'GET', tone: 'info' });
    expect(methodBadgeFor('POST').tone).toBe('warning');
    expect(methodBadgeFor('DELETE').tone).toBe('destructive');
    expect(methodBadgeFor('HEAD').tone).toBe('muted');
  });
});

describe('durationBarPercent', () => {
  it('scales to the longest duration', () => {
    expect(durationBarPercent(500, 1000)).toBe(50);
    expect(durationBarPercent(1000, 1000)).toBe(100);
  });

  it('is 0 without a scale or without a duration', () => {
    expect(durationBarPercent(0, 0)).toBe(0);
    expect(durationBarPercent(10, 0)).toBe(0);
    expect(durationBarPercent(0, 100)).toBe(0);
  });

  it('keeps a non-zero duration visible and never exceeds 100', () => {
    expect(durationBarPercent(1, 100000)).toBe(2);
    expect(durationBarPercent(2000, 1000)).toBe(100);
  });
});

describe('startLabel', () => {
  it('always has the date and the milliseconds, as the logs table', () => {
    expect(startLabel('2026-10-22T10:00:00.123Z').text).toMatch(/^Oct 22.*\.123$/);
  });

  it('puts the full millisecond timestamp with the zone in the title', () => {
    const label = startLabel('2026-10-22T10:00:00.123Z');
    expect(label.title).toMatch(/Oct 22/);
    expect(label.title).toMatch(/\.123/);
    expect(label.title).toMatch(/UTC/);
  });
});
