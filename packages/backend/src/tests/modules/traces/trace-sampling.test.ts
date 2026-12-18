import { describe, it, expect } from 'vitest';
import {
  RANDOMNESS_BITS,
  rateToThreshold,
  parseTraceState,
  traceRandomness,
  decideSpan,
} from '../../../modules/traces/trace-sampling.js';

const hex = (n: bigint) => n.toString(16).padStart(14, '0');
const PREFIX = 'a'.repeat(18);
const id = (tail: string) => PREFIX + tail;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('trace sampling decision', () => {
  it('RANDOMNESS_BITS is 56', () => {
    expect(RANDOMNESS_BITS).toBe(56n);
  });

  it('TS01 hand-checked thresholds', () => {
    expect(hex(rateToThreshold(100))).toBe('00000000000000');
    expect(hex(rateToThreshold(50))).toBe('80000000000000');
    expect(hex(rateToThreshold(25))).toBe('c0000000000000');
    expect(hex(rateToThreshold(10))).toBe('e6666666666667');
    expect(hex(rateToThreshold(1))).toBe('fd70a3d70a3d71');
    expect(hex(rateToThreshold(0.1))).toBe('ffbe76c8b43959');
  });

  it('TS02 boundaries', () => {
    const keep = (tail: string, p: number) => decideSpan({ traceId: id(tail) }, p).keep;
    expect(keep('7fffffffffffff', 50)).toBe(false);
    expect(keep('80000000000000', 50)).toBe(true);
    expect(keep('e6666666666666', 10)).toBe(false);
    expect(keep('e6666666666667', 10)).toBe(true);
    expect(keep('00000000000000', 100)).toBe(true);
    expect(keep('ffffffffffffff', 100)).toBe(true);
  });

  it('TS03 th decode', () => {
    const w = (th: string) => decideSpan({ traceId: id('ffffffffffffff'), traceState: `ot=th:${th}` }, 100).weight;
    expect(w('8')).toBeCloseTo(2, 9);
    expect(w('c')).toBeCloseTo(4, 9);
    expect(w('0')).toBeCloseTo(1, 9);
    expect(w('e6666666666666')).toBeCloseTo(10, 9);
  });

  it('TS04 combination with the project rate', () => {
    const d = (th: string, p: number) => decideSpan({ traceId: id('ffffffffffffff'), traceState: `ot=th:${th}` }, p);
    expect(d('8', 10).weight).toBeCloseTo(10, 9);
    expect(d('c', 50).weight).toBeCloseTo(4, 9);
    expect(d('e6666666666666', 10).weight).toBeCloseTo(10, 9);
  });

  it('TS05 rv wins over the trace id and other members are skipped', () => {
    const traceId = id('ffffffffffffff');
    expect(decideSpan({ traceId, traceState: 'ot=rv:00000000000000' }, 50).keep).toBe(false);
    expect(decideSpan({ traceId, traceState: 'OT=rv:00000000000000' }, 50).keep).toBe(true);
    const parsed = parseTraceState('congo=x,ot=th:8;rv:90000000000000;p:1');
    expect(parsed.th).toBe(0x80000000000000n);
    expect(parsed.rv).toBe(0x90000000000000n);
    expect(parseTraceState('ot=TH:C;RV:ABCDEF01234567')).toEqual({ th: null, rv: null });
    expect(parseTraceState('ot=th:C;rv:ABCDEF01234567')).toEqual({ th: 0xc0000000000000n, rv: 0xabcdef01234567n });
  });

  it('TS06 hostile input gives weight 1 and never throws', () => {
    const traceId = id('ffffffffffffff');
    const inputs = [
      'ot=th:8,ot=th:c',
      'ot=th:123456789abcdef',
      'ot=th:g',
      'ot=rv:123',
      'ot=' + 'x'.repeat(300),
      'ot=th:8;;;',
      '',
      undefined,
      ',,,',
      'ot',
      'ot=:',
    ];
    for (const traceState of inputs) {
      expect(() => decideSpan({ traceId, traceState }, 100)).not.toThrow();
      expect(decideSpan({ traceId, traceState }, 100).weight).toBe(1);
    }
    // a bad th does not drop a good rv
    expect(parseTraceState('ot=th:g;rv:90000000000000')).toEqual({ th: null, rv: 0x90000000000000n });
    expect(parseTraceState('ot=th:8;rv:123')).toEqual({ th: 0x80000000000000n, rv: null });
  });

  it('TS07 trace id fallback is deterministic', () => {
    const a = traceRandomness('0123456789abcdef', null);
    expect(traceRandomness('0123456789abcdef', null)).toBe(a);
    expect(traceRandomness('not-a-hex-trace-id', null)).toBe(traceRandomness('not-a-hex-trace-id', null));
    expect(a < 1n << 56n).toBe(true);
    const lower = 'abcdef0123456789abcdef0123456789';
    expect(traceRandomness(lower.toUpperCase(), null)).toBe(traceRandomness(lower, null));
    expect(traceRandomness(lower, null)).toBe(0xcdef0123456789n);
    expect(traceRandomness(lower, 5n)).toBe(5n);
  });

  it('TS08 kept share on random ids', () => {
    const rnd = mulberry32(1);
    const word = () => Math.floor(rnd() * 0x100000000).toString(16).padStart(8, '0');
    let kept = 0;
    for (let i = 0; i < 10000; i++) {
      const traceId = word() + word() + word() + word();
      if (decideSpan({ traceId }, 10).keep) kept++;
    }
    expect(kept).toBeGreaterThan(850);
    expect(kept).toBeLessThan(1150);
  });

  it('TS09 invalid rates throw RangeError', () => {
    for (const p of [0.0999, 100.5, NaN, 12.3456, Infinity, 0, -1]) {
      expect(() => rateToThreshold(p)).toThrow(RangeError);
    }
    expect(() => rateToThreshold(12.345)).not.toThrow();
  });

  it('TS10 non-random (counter) ids are all dropped at 50 percent', () => {
    for (let i = 1; i <= 10; i++) {
      const traceId = '0'.repeat(31) + i.toString(16).slice(-1);
      expect(decideSpan({ traceId }, 50).keep).toBe(false);
    }
  });

  it('TS10 a threshold the span could not have passed is not believed', () => {
    const w = (tail: string, traceState: string) => decideSpan({ traceId: id(tail), traceState }, 100).weight;
    expect(w('fffffffffffffe', 'ot=th:ffffffffffffff')).toBe(1);
    expect(w('7fffffffffffff', 'ot=th:8')).toBe(1);
    expect(w('80000000000000', 'ot=th:8')).toBe(2);
    // The randomness the sender declares decides, as for keep.
    expect(w('ffffffffffffff', 'ot=th:8;rv:00000000000000')).toBe(1);
    expect(w('00000000000000', 'ot=th:8;rv:90000000000000')).toBe(2);
  });

  it('weight without upstream threshold is 100 / percent', () => {
    expect(decideSpan({ traceId: id('ffffffffffffff') }, 25).weight).toBe(4);
    expect(decideSpan({ traceId: id('ffffffffffffff') }, 100).weight).toBe(1);
  });

  it('reuses the decision for the same inputs', () => {
    const span = { traceId: id('ffffffffffffff'), traceState: 'ot=th:8' };
    expect(decideSpan(span, 10)).toBe(decideSpan({ ...span }, 10));
  });
});
