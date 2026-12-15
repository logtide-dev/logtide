import { describe, it, expect } from 'vitest';
import { barGeometry, MIN_BAR_WIDTH_PERCENT } from './waterfall';

const T0 = Date.parse('2026-10-22T10:00:00.000Z');
const WHOLE = { from: 0, to: 1000 };

describe('barGeometry', () => {
  it('positions a normal span', () => {
    const g = barGeometry(T0 + 250, T0 + 750, WHOLE, T0);
    expect(g.leftPct).toBeCloseTo(25);
    expect(g.widthPct).toBeCloseTo(50);
    expect(g.visible).toBe(true);
  });

  it('clamps a child that starts before the trace', () => {
    const g = barGeometry(T0 - 200, T0 + 300, WHOLE, T0);
    expect(g.leftPct).toBe(0);
    expect(g.widthPct).toBeCloseTo(30);
  });

  it('clamps a child that overflows its parent to the right', () => {
    const g = barGeometry(T0 + 900, T0 + 2000, WHOLE, T0);
    expect(g.leftPct).toBeCloseTo(90);
    expect(g.leftPct + g.widthPct).toBeLessThanOrEqual(100);
  });

  it('is relative to the zoom window', () => {
    const g = barGeometry(T0 + 500, T0 + 600, { from: 400, to: 800 }, T0);
    expect(g.leftPct).toBeCloseTo(25);
    expect(g.widthPct).toBeCloseTo(25);
  });

  it('marks spans outside the window as not visible', () => {
    expect(barGeometry(T0 + 10, T0 + 20, { from: 400, to: 800 }, T0).visible).toBe(false);
    expect(barGeometry(T0 + 900, T0 + 950, { from: 400, to: 800 }, T0).visible).toBe(false);
    expect(barGeometry(T0 + 300, T0 + 500, { from: 400, to: 800 }, T0).visible).toBe(true);
  });

  it('uses the minimum width for zero duration spans and zero length windows', () => {
    expect(barGeometry(T0 + 500, T0 + 500, { from: 0, to: 100000 }, T0).widthPct).toBe(MIN_BAR_WIDTH_PERCENT);
    const g = barGeometry(T0, T0, { from: 0, to: 0 }, T0);
    expect(g.widthPct).toBe(MIN_BAR_WIDTH_PERCENT);
    expect(g.leftPct).toBe(0);
  });

  it('keeps a span at the right edge inside the track', () => {
    const g = barGeometry(T0 + 1000, T0 + 1000, WHOLE, T0);
    expect(g.leftPct + g.widthPct).toBeLessThanOrEqual(100);
    expect(g.widthPct).toBeGreaterThanOrEqual(MIN_BAR_WIDTH_PERCENT);
  });

  it('treats an end before the start as a point', () => {
    const g = barGeometry(T0 + 500, T0 + 100, WHOLE, T0);
    expect(g.leftPct).toBeCloseTo(50);
    expect(g.widthPct).toBe(MIN_BAR_WIDTH_PERCENT);
  });

  it('never returns NaN for garbage input', () => {
    const g = barGeometry(NaN, NaN, { from: NaN, to: NaN }, NaN);
    expect(Number.isFinite(g.leftPct)).toBe(true);
    expect(Number.isFinite(g.widthPct)).toBe(true);
  });
});
