<script lang="ts">
  import type { TraceRecord } from '$lib/api/traces';
  import type { TraceComparison } from '$lib/utils/trace-compare';
  import { traceDetailUrl } from '$lib/utils/trace-links';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import { formatDuration } from '../format';
  import { formatDelta } from './compare-model';

  interface Props {
    a: TraceRecord;
    b: TraceRecord;
    comparison: TraceComparison;
    projectId: string;
  }

  let { a, b, comparison, projectId }: Props = $props();

  const totals = $derived(comparison.totals);
  const durationDelta = $derived(totals.durationB - totals.durationA);
  const spanDelta = $derived(totals.spansB - totals.spansA);
  const errorDelta = $derived(totals.errorsB - totals.errorsA);

  function count(n: number): string {
    return n.toLocaleString('en-US');
  }

  function signed(n: number): string {
    return n === 0 ? '0' : `${n > 0 ? '+' : '-'}${Math.abs(n).toLocaleString('en-US')}`;
  }

  function tone(n: number): string {
    if (n === 0) return 'text-muted-foreground';
    return n > 0 ? 'text-warning-text' : 'text-success-text';
  }

  const cards = $derived([
    { label: 'A', trace: a, duration: totals.durationA, spans: totals.spansA, errors: totals.errorsA },
    { label: 'B', trace: b, duration: totals.durationB, spans: totals.spansB, errors: totals.errorsB },
  ]);
</script>

<section aria-label="Traces compared" class="grid gap-2 md:grid-cols-2" data-testid="compare-header">
  {#each cards as card (card.label)}
    <div class="min-w-0 rounded-lg border bg-card px-3 py-2" data-trace={card.label}>
      <div class="flex min-w-0 items-center gap-2">
        <span class="inline-flex size-5 shrink-0 items-center justify-center rounded bg-muted font-mono text-[11px] font-semibold">{card.label}</span>
        <a
          href={traceDetailUrl(card.trace.trace_id, projectId)}
          class="min-w-0 flex-1 truncate text-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          title={card.trace.root_operation_name ?? card.trace.trace_id}
        >{card.trace.root_operation_name ?? 'Unnamed trace'}</a>
        <span class="max-w-[7rem] shrink-0 truncate font-mono text-[11px] text-muted-foreground" title={card.trace.trace_id}>{card.trace.trace_id}</span>
      </div>
      <p class="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground" data-testid="compare-card-meta">
        <span class="truncate" title={card.trace.root_service_name ?? card.trace.service_name}>{card.trace.root_service_name ?? card.trace.service_name}</span>
        <span aria-hidden="true">&middot;</span>
        <span class="font-mono"><Timestamp value={card.trace.start_time} precision="ms" /></span>
        <SeverityBadge kind="state" value={card.trace.error ? 'failed' : 'ok'} />
      </p>
      <dl class="mt-1.5 flex flex-wrap gap-x-5 gap-y-1 text-xs">
        <div>
          <dt class="text-[10px] uppercase tracking-[0.06em] text-muted-foreground">Duration</dt>
          <dd class="font-mono text-[13px] font-semibold tabular-nums">{formatDuration(card.duration)}</dd>
        </div>
        <div>
          <dt class="text-[10px] uppercase tracking-[0.06em] text-muted-foreground">Spans</dt>
          <dd class="font-mono text-[13px] font-semibold tabular-nums">{count(card.spans)}</dd>
        </div>
        <div>
          <dt class="text-[10px] uppercase tracking-[0.06em] text-muted-foreground">Errors</dt>
          <dd class="font-mono text-[13px] font-semibold tabular-nums {card.errors > 0 ? 'text-destructive-text' : ''}">{count(card.errors)}</dd>
        </div>
      </dl>
    </div>
  {/each}
  <div
    role="group"
    aria-label="Differences, B minus A"
    class="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-lg border bg-card px-3 py-1.5 text-xs md:col-span-2"
    data-testid="compare-deltas"
  >
    <span class="text-[10px] uppercase tracking-[0.06em] text-muted-foreground">B minus A</span>
    <span class="flex gap-1.5"><span class="text-muted-foreground">Duration</span><span class="font-mono font-semibold tabular-nums {tone(durationDelta)}" data-testid="delta-duration">{formatDelta(durationDelta)}</span></span>
    <span class="flex gap-1.5"><span class="text-muted-foreground">Spans</span><span class="font-mono font-semibold tabular-nums {tone(spanDelta)}" data-testid="delta-spans">{signed(spanDelta)}</span></span>
    <span class="flex gap-1.5"><span class="text-muted-foreground">Errors</span><span class="font-mono font-semibold tabular-nums {tone(errorDelta)}" data-testid="delta-errors">{signed(errorDelta)}</span></span>
  </div>
</section>
