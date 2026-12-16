/** A percentile of fewer stored spans than this is shown muted with its sample size. */
export const FEW_SAMPLES_BELOW = 10;

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The hint under a table, chart or heatmap. `stored` is the number of stored spans behind it, when known. */
export function estimatedText(stored: number | null): string {
  const lead = 'Estimated from a sampled project.';
  if (stored === null || !Number.isFinite(stored)) return lead;
  const n = Math.round(stored).toLocaleString('en-US');
  return `${lead} ${n} ${plural(Math.round(stored), 'span is', 'spans are')} stored.`;
}

/** Title of a percentile cell with few samples; reads the STORED count, never the estimate. */
export function fewSamplesTitle(stored: number | undefined | null): string | undefined {
  if (typeof stored !== 'number' || !Number.isFinite(stored) || stored >= FEW_SAMPLES_BELOW) return undefined;
  const n = Math.max(0, Math.round(stored));
  return `Based on ${n.toLocaleString('en-US')} ${plural(n, 'span', 'spans')}`;
}

/**
 * The `~` of an estimated number. A zero is exact (nothing was stored), and a "<0.1" style text is already
 * approximate, so neither gets it. The text stays inside its cell, so no column changes width.
 */
export function markEstimated(text: string, estimated: boolean | undefined, value: number): string {
  return estimated === true && value > 0 && !text.startsWith('<') ? `~${text}` : text;
}

/** Sum of the stored spans of the groups; null when some group does not say (an older server). */
export function storedTotal(groups: Array<{ stored?: number }>): number | null {
  let sum = 0;
  for (const group of groups) {
    if (typeof group.stored !== 'number' || !Number.isFinite(group.stored)) return null;
    sum += group.stored;
  }
  return groups.length > 0 ? sum : null;
}
