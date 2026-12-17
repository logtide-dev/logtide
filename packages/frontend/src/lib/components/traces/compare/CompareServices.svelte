<script lang="ts">
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import type { ServiceCompareRow } from '$lib/utils/trace-compare';
  import { formatDuration } from '../format';
  import { formatDelta } from './compare-model';

  interface Props {
    rows: ServiceCompareRow[];
    /** Services of both traces in a stable order, for the dots. */
    serviceOrder?: string[];
  }

  let { rows, serviceOrder = [] }: Props = $props();

  const sorted = $derived(
    [...rows].sort((a, b) => Math.abs(b.deltaMs) - Math.abs(a.deltaMs) || a.service.localeCompare(b.service))
  );

  function tone(delta: number): string {
    if (delta === 0) return 'text-muted-foreground';
    return delta > 0 ? 'text-warning-text' : 'text-success-text';
  }
</script>

<section class="overflow-hidden rounded-lg border bg-card" aria-label="Time by service">
  <table class="w-full table-fixed text-xs">
    <caption class="sr-only">Self time per service in each trace</caption>
    <thead>
      <tr class="h-9 border-b bg-muted text-xs font-medium text-muted-foreground">
        <th scope="col" class="px-3 py-1.5 text-left font-medium">Service</th>
        <th scope="col" class="w-14 px-1 py-1.5 text-right font-medium md:w-20 md:px-2">In A</th>
        <th scope="col" class="w-14 px-1 py-1.5 text-right font-medium md:w-20 md:px-2">In B</th>
        <th scope="col" class="w-16 px-2 py-1.5 text-right font-medium md:w-20 md:px-3">Delta</th>
      </tr>
    </thead>
    <tbody>
      {#each sorted as row (row.service)}
        <tr class="border-b border-border/40 last:border-0" data-service-row>
          <td class="px-3 py-1.5 max-md:pr-1">
            <span class="flex min-w-0 items-center gap-1.5">
              <span class="size-2 shrink-0 rounded-full" style="background: {serviceColorVar(row.service, serviceOrder)}" aria-hidden="true"></span>
              <span class="truncate" title={row.service}>{row.service}</span>
            </span>
          </td>
          <td class="px-1 py-1.5 text-right font-mono tabular-nums md:px-2">{formatDuration(row.selfMsA)}</td>
          <td class="px-1 py-1.5 text-right font-mono tabular-nums md:px-2">{formatDuration(row.selfMsB)}</td>
          <td class="px-2 py-1.5 text-right font-mono tabular-nums md:px-3 {tone(row.deltaMs)}">{formatDelta(row.deltaMs)}</td>
        </tr>
      {/each}
    </tbody>
  </table>
</section>
