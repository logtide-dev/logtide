import { describe, expect, it } from 'vitest';
import type { Cost } from '$lib/api/traces';
import { costExplanation, costLabel, formatUsd } from './cost';

const cost = (over: Partial<Cost> = {}): Cost => ({
  usd: 1.5, partial: false, missingModels: [], unpricedTokens: false, missingUsage: false, ...over,
});

describe('cost display', () => {
  it('keeps amounts under a cent readable', () => {
    expect([formatUsd(0), formatUsd(0.000004), formatUsd(0.009999), formatUsd(0.01), formatUsd(1234.5)]).toEqual([
      '$0.00', '<$0.01', '<$0.01', '$0.01', '$1,234.50',
    ]);
  });

  it('marks a higher real cost with a plus and never writes an unknown one as zero', () => {
    expect(costLabel(cost())).toBe('$1.50');
    expect(costLabel(cost({ partial: true }))).toBe('$1.50+');
    expect(costLabel(cost({ usd: null, partial: true, missingModels: ['m'] }))).toBe('Price not set');
    expect(costLabel(cost({ usd: null, partial: true, missingUsage: true }))).toBe('Unknown');
    expect(costLabel(cost({ usd: null }))).toBe('-');
    expect(costLabel(null)).toBe('-');
    expect(costLabel(undefined)).toBe('-');
  });

  it('says why, naming the models', () => {
    expect(costExplanation(cost())).toBe('');
    expect(costExplanation(cost({ partial: true, missingModels: ['a', 'b'] }))).toBe('No price set for a, b.');
    expect(costExplanation(cost({ partial: true, unpricedTokens: true, missingUsage: true }))).toBe(
      'Reasoning or audio tokens have no price of their own. Some calls carried no token counts.',
    );
  });
});
