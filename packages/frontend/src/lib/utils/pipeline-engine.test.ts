import { describe, it, expect } from 'vitest';
import { pipelinesNotApplied, engineLabel } from './pipeline-engine';

describe('pipeline engine helpers', () => {
  it('flags ClickHouse and MongoDB only', () => {
    expect(pipelinesNotApplied('clickhouse')).toBe(true);
    expect(pipelinesNotApplied('mongodb')).toBe(true);
    expect(pipelinesNotApplied('timescale')).toBe(false);
    expect(pipelinesNotApplied(null)).toBe(false);
    expect(pipelinesNotApplied(undefined)).toBe(false);
  });
  it('labels engines', () => {
    expect(engineLabel('clickhouse')).toBe('ClickHouse');
    expect(engineLabel('mongodb')).toBe('MongoDB');
  });
});
