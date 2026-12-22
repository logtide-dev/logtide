import { describe, it, expect } from 'vitest';
import { legendSpace } from './legend-space';

const labels = ['Logs', 'Log errors', 'Spans', 'Span errors', 'Detections', 'Alerts'];

describe('legendSpace', () => {
  it('keeps one row on a wide chart or before the width is known', () => {
    expect(legendSpace(labels, 900)).toBe(32);
    expect(legendSpace(labels, 0)).toBe(32);
  });

  it('makes room for the second row on a phone', () => {
    expect(legendSpace(labels, 296)).toBe(56);
  });
});
