import { describe, it, expect } from 'vitest';
import { changeText, formatRate, ingestionRange, problemRows } from './ingestion-view';

describe('ingestion view', () => {
  it('falls back to 24 hours for an unknown range', () => {
    expect(ingestionRange('7d').seconds).toBe(604_800);
    expect(ingestionRange('x').value).toBe('24h');
    expect(ingestionRange(null).value).toBe('24h');
  });

  it('formats rates without hiding a quiet source', () => {
    expect(formatRate(0, 3600)).toBe('0');
    expect(formatRate(1, 3600)).toBe('<0.01');
    expect(formatRate(9000, 3600)).toBe('2.5');
    expect(formatRate(3600 * 1234, 3600)).toBe('1,234');
  });

  it('compares with the previous period only when there is one', () => {
    expect(changeText(112, 100, 'previous hour')).toBe('+12% vs previous hour');
    expect(changeText(50, 100, 'previous hour')).toBe('-50% vs previous hour');
    expect(changeText(50, 0, 'previous hour')).toBeNull();
  });

  it('lists only what happened, lost data first', () => {
    const rows = problemRows([
      { type: 'ingestion.spans_sampled_out', count: 900, projects: [] },
      { type: 'ingestion.revoked_key', count: 2, projects: [] },
      { type: 'ingestion.pii_rejected', count: 0, projects: [] },
    ]);
    expect(rows.map((r) => r.type)).toEqual(['ingestion.revoked_key', 'ingestion.spans_sampled_out']);
  });
});
