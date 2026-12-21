import { describe, it, expect } from 'vitest';
import { adjustClockSkew, describeSkew, type ClockSkewSpan } from './clock-skew';

const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();

function span(
  id: string,
  parent: string | null,
  service: string,
  start: number,
  end: number,
  extra: Partial<ClockSkewSpan> = {}
): ClockSkewSpan {
  return {
    span_id: id,
    parent_span_id: parent,
    service_name: service,
    start_time: iso(start),
    end_time: iso(end),
    ...extra,
  };
}

const startOf = (r: { spans: ClockSkewSpan[] }, id: string) =>
  Date.parse(r.spans.find((s) => s.span_id === id)!.start_time) - T0;
const endOf = (r: { spans: ClockSkewSpan[] }, id: string) =>
  Date.parse(r.spans.find((s) => s.span_id === id)!.end_time) - T0;

describe('adjustClockSkew', () => {
  it('leaves a consistent trace untouched (same references)', () => {
    const input = [span('a', null, 'web', 0, 100), span('b', 'a', 'api', 10, 60)];
    const r = adjustClockSkew(input);
    expect(r.adjustedCount).toBe(0);
    expect(r.maxDeltaMs).toBe(0);
    expect(r.spans[0]).toBe(input[0]);
    expect(r.spans[1]).toBe(input[1]);
  });

  it('centers a shorter child whose clock is 5 minutes off', () => {
    // browser span (50 ms) on a phone clock 5 minutes behind, server span (24 ms) on the right clock
    const r = adjustClockSkew([span('p', null, 'browser', -300_000, -299_950), span('s', 'p', 'api', 0, 24)]);
    expect(startOf(r, 's')).toBe(-300_000 + 13);
    expect(endOf(r, 's') - startOf(r, 's')).toBe(24);
    const out = r.spans.find((x) => x.span_id === 's') as { clock_skew?: { delta_ms: number } };
    expect(out.clock_skew?.delta_ms).toBe(-300_000 + 13);
  });

  it('aligns to the parent start when the child is longer than the parent', () => {
    const r = adjustClockSkew([span('p', null, 'a', 0, 20), span('c', 'p', 'b', 5_000, 5_100)]);
    expect(startOf(r, 'c')).toBe(0);
    expect(endOf(r, 'c')).toBe(100);
  });

  it('shifts the whole subtree of an adjusted child, same-service descendants included', () => {
    const r = adjustClockSkew([
      span('p', null, 'web', 0, 100),
      span('c', 'p', 'api', 10_000, 10_040),
      span('g', 'c', 'api', 10_010, 10_030),
      span('h', 'g', 'db', 10_012, 10_020),
    ]);
    expect(startOf(r, 'c')).toBe(30);
    expect(startOf(r, 'g')).toBe(40);
    expect(startOf(r, 'h')).toBe(42);
    expect(r.adjustedCount).toBe(3);
  });

  it('does not adjust a child of the same service', () => {
    const r = adjustClockSkew([span('p', null, 'api', 0, 100), span('c', 'p', 'api', 500, 600)]);
    expect(r.adjustedCount).toBe(0);
  });

  it('adjusts a child that only ends after its parent', () => {
    const r = adjustClockSkew([span('p', null, 'a', 0, 100), span('c', 'p', 'b', 90, 150)]);
    expect(startOf(r, 'c')).toBe(20);
    expect(endOf(r, 'c')).toBe(80);
  });

  it('ignores a sub-millisecond overflow (rounding between services)', () => {
    const r = adjustClockSkew([span('p', null, 'a', 0, 100), span('c', 'p', 'b', -1, 100)]);
    expect(r.adjustedCount).toBe(0);
  });

  it('does not move consumer spans, which legitimately run after the producer', () => {
    const r = adjustClockSkew([
      span('p', null, 'a', 0, 10),
      span('c', 'p', 'b', 5_000, 5_100, { kind: 'CONSUMER' }),
    ]);
    expect(r.adjustedCount).toBe(0);
  });

  it('chains adjustments through several service hops', () => {
    const r = adjustClockSkew([
      span('a', null, 'web', 0, 200),
      span('b', 'a', 'api', 100_000, 100_100),
      span('c', 'b', 'db', 400_000, 400_020),
    ]);
    expect(startOf(r, 'b')).toBe(50);
    expect(startOf(r, 'c')).toBe(50 + 40);
    expect(endOf(r, 'c')).toBeLessThanOrEqual(endOf(r, 'b'));
  });

  it('keeps the raw times and shifts event times with the span', () => {
    const child = span('c', 'p', 'b', 10_000, 10_020, {
      events: [{ name: 'exception', time: iso(10_005) }],
    });
    const r = adjustClockSkew([span('p', null, 'a', 0, 100), child]);
    const out = r.spans.find((s) => s.span_id === 'c') as ClockSkewSpan & {
      clock_skew: { raw_start_time: string; raw_end_time: string };
    };
    expect(out.clock_skew.raw_start_time).toBe(child.start_time);
    expect(out.clock_skew.raw_end_time).toBe(child.end_time);
    expect(Date.parse(out.events![0].time as string) - T0).toBe(startOf(r, 'c') + 5);
  });

  it('does not mutate its input', () => {
    const input = [span('p', null, 'a', 0, 100), span('c', 'p', 'b', 10_000, 10_020)];
    const before = JSON.stringify(input);
    adjustClockSkew(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('survives cycles, missing parents and unparseable times', () => {
    const r = adjustClockSkew([
      span('x', 'y', 'a', 0, 10),
      span('y', 'x', 'b', 5_000, 5_010),
      span('o', 'ghost', 'a', 0, 10),
      { ...span('bad', 'o', 'b', 0, 0), start_time: 'nope', end_time: 'nope' },
    ]);
    expect(r.adjustedCount).toBe(0);
    expect(r.spans).toHaveLength(4);
  });
});

describe('describeSkew', () => {
  it('formats direction and magnitude', () => {
    expect(describeSkew(-300_000)).toBe('5 min earlier');
    expect(describeSkew(1500)).toBe('1.5 s later');
    expect(describeSkew(-12.4)).toBe('12 ms earlier');
    expect(describeSkew(7_200_000)).toBe('2 h later');
  });
});
