import { describe, it, expect } from 'vitest';
import { toSecurityWindow, windowBounds, windowSpanMs } from './security-window';

const custom = { kind: 'custom' as const, from: '2026-08-01T00:00:00.000Z', to: '2026-09-10T00:00:00.000Z' };

describe('security window', () => {
  it('keeps the preset the user chose', () => {
    expect(toSecurityWindow({ kind: 'preset', preset: '6h' })).toEqual({ timeRange: '6h' });
  });

  it('keeps a window chosen by hand, however long', () => {
    expect(toSecurityWindow(custom)).toEqual({ from: custom.from, to: custom.to });
    expect(windowSpanMs(toSecurityWindow(custom))).toBe(40 * 86_400_000);
  });

  it('turns a preset into instants', () => {
    expect(windowBounds({ timeRange: '24h' }, new Date('2026-08-02T00:00:00.000Z'))).toEqual({
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-02T00:00:00.000Z',
    });
  });
});
