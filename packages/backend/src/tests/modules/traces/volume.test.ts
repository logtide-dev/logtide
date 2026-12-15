import { describe, it, expect } from 'vitest';
import { zeroFillVolume } from '../../../modules/traces/volume.js';

describe('zeroFillVolume', () => {
  const H = 3600 * 1000;

  it('fills every bucket from the floored start to the bucket of to', () => {
    const from = new Date(10 * H + 20 * 60 * 1000);
    const to = new Date(13 * H + 5 * 60 * 1000);
    const out = zeroFillVolume([], from, to, 3600);
    expect(out.map((b) => b.time)).toEqual([
      new Date(10 * H).toISOString(),
      new Date(11 * H).toISOString(),
      new Date(12 * H).toISOString(),
      new Date(13 * H).toISOString(),
    ]);
    expect(out.every((b) => b.total === 0 && b.errors === 0)).toBe(true);
  });

  it('merges reservoir rows by bucket start', () => {
    const out = zeroFillVolume(
      [{ time: new Date(11 * H), total: 4, errors: 1 }],
      new Date(10 * H),
      new Date(12 * H),
      3600
    );
    expect(out).toEqual([
      { time: new Date(10 * H).toISOString(), total: 0, errors: 0 },
      { time: new Date(11 * H).toISOString(), total: 4, errors: 1 },
      { time: new Date(12 * H).toISOString(), total: 0, errors: 0 },
    ]);
  });

  it('keeps a row that falls outside the generated range out of the series', () => {
    const out = zeroFillVolume(
      [{ time: new Date(99 * H), total: 4, errors: 1 }],
      new Date(10 * H),
      new Date(10 * H),
      3600
    );
    expect(out).toEqual([{ time: new Date(10 * H).toISOString(), total: 0, errors: 0 }]);
  });
});
