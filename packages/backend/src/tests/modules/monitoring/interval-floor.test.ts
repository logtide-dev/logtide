import { describe, it, expect } from 'vitest';
import { isDueWithFloor } from '../../../modules/monitoring/interval-floor.js';

const now = new Date('2026-12-07T12:00:00Z');
const ago = (seconds: number) => new Date(now.getTime() - seconds * 1000);

describe('isDueWithFloor', () => {
  it('is due when the monitor was never checked', () => {
    expect(isDueWithFloor(null, 60, 300, now)).toBe(true);
  });

  it('is due by its own interval when there is no floor', () => {
    expect(isDueWithFloor(ago(31), 30, null, now)).toBe(true);
  });

  it('is not due when the floor is higher than the elapsed time', () => {
    expect(isDueWithFloor(ago(31), 30, 300, now)).toBe(false);
  });

  it('is due once the floor has elapsed', () => {
    expect(isDueWithFloor(ago(300), 30, 300, now)).toBe(true);
  });

  it('keeps the monitor own interval when it is above the floor', () => {
    expect(isDueWithFloor(ago(400), 600, 300, now)).toBe(false);
  });
});
