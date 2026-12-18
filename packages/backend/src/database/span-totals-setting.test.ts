import { describe, expect, it } from 'vitest';
import { clickHouseSpanTotals } from './span-totals-setting.js';

describe('clickHouseSpanTotals', () => {
  it('is off unless asked for', () => {
    expect(clickHouseSpanTotals({})).toBe(false);
    expect(clickHouseSpanTotals({ CLICKHOUSE_SPAN_TOTALS: '' })).toBe(false);
    expect(clickHouseSpanTotals({ CLICKHOUSE_SPAN_TOTALS: 'false' })).toBe(false);
    expect(clickHouseSpanTotals({ SPAN_TOTALS: 'true' })).toBe(false);
  });

  it('is on with CLICKHOUSE_SPAN_TOTALS=true', () => {
    expect(clickHouseSpanTotals({ CLICKHOUSE_SPAN_TOTALS: 'true' })).toBe(true);
    expect(clickHouseSpanTotals({ CLICKHOUSE_SPAN_TOTALS: 'true', SPAN_TOTALS: 'true' })).toBe(true);
  });

  it('SPAN_TOTALS=false wins', () => {
    expect(clickHouseSpanTotals({ CLICKHOUSE_SPAN_TOTALS: 'true', SPAN_TOTALS: 'false' })).toBe(false);
  });
});
