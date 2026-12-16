import type { FilterChip, TraceUrlFilters } from '$lib/utils/trace-filters';

const ms = (n: number) => `${n.toLocaleString('en-US')} ms`;

/**
 * Chips of the Analyze tab. Here `service`, `operation` and `status` filter spans, while on the Traces tab
 * `service` is the root service of the trace, so the labels say which one this is. Root operation and the
 * Operations scope do not apply to spans and get no chip.
 */
export function activeAnalyzeChips(filters: TraceUrlFilters): FilterChip[] {
  const chips: FilterChip[] = [];
  for (const value of filters.services) {
    chips.push({
      id: `span-service:${value}`,
      label: `Span service: ${value}`,
      clear: { services: filters.services.filter((v) => v !== value) },
    });
  }
  if (filters.operation) {
    chips.push({ id: 'operation', label: `Span operation: ${filters.operation}`, clear: { operation: undefined } });
  }
  for (const value of filters.kinds) {
    chips.push({
      id: `kind:${value}`,
      label: `Kind: ${value}`,
      clear: { kinds: filters.kinds.filter((v) => v !== value) },
    });
  }
  if (filters.status) {
    chips.push({
      id: 'status',
      label: filters.status === 'errors' ? 'Error spans only' : 'Without errors',
      clear: { status: undefined },
    });
  }
  for (const value of filters.spanStatuses) {
    chips.push({
      id: `span-status:${value}`,
      label: `Span status: ${value}`,
      clear: { spanStatuses: filters.spanStatuses.filter((v) => v !== value) },
    });
  }
  const { minDuration, maxDuration } = filters;
  if (minDuration !== undefined || maxDuration !== undefined) {
    const label =
      minDuration !== undefined && maxDuration !== undefined
        ? `${ms(minDuration)} to ${ms(maxDuration)}`
        : minDuration !== undefined
          ? `over ${ms(minDuration)}`
          : `under ${ms(maxDuration as number)}`;
    chips.push({ id: 'duration', label: `Duration: ${label}`, clear: { minDuration: undefined, maxDuration: undefined } });
  }
  return chips;
}
