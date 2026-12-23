import type { Cost } from '$lib/api/traces';

export const AI_PRICES_URL = '/dashboard/settings/ai-prices';

/** Dollars with two decimals; an amount under a cent is not rounded down to nothing. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return '<$0.01';
  return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** "+" means the real cost is higher. An unknown cost is words, never an amount. */
export function costLabel(cost: Cost | null | undefined): string {
  if (!cost) return '-';
  if (cost.usd !== null) return `${formatUsd(cost.usd)}${cost.partial ? '+' : ''}`;
  if (cost.missingModels.length > 0) return 'Price not set';
  return cost.missingUsage ? 'Unknown' : '-';
}

export function costExplanation(cost: Cost | null | undefined): string {
  if (!cost) return '';
  return [
    cost.missingModels.length > 0 ? `No price set for ${cost.missingModels.join(', ')}.` : '',
    cost.unpricedTokens ? 'Reasoning or audio tokens have no price of their own.' : '',
    cost.missingUsage ? 'Some calls carried no token counts.' : '',
    cost.sampled ? 'Some turns were sampled out and are not counted.' : '',
    cost.cacheOutsideInput ? 'Some calls reported more cached tokens than input tokens, so their input may be incomplete.' : '',
  ]
    .filter(Boolean)
    .join(' ');
}
