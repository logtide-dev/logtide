<script lang="ts">
  // The patterns view of the logs explorer: the same query and window as the
  // table, grouped by recurring message and compared with another period.
  import { get } from 'svelte/store';
  import { untrack } from 'svelte';
  import { authStore } from '$lib/stores/auth';
  import type { TimeRangeValue } from '$lib/stores/scope-url';
  import {
    getLogPatterns,
    PatternsError,
    type PatternComparison,
    type PatternsRequest,
    type PatternsResponse,
  } from '$lib/api/log-patterns';
  import { resolveRange } from '$lib/stores/scope-url';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import TimeRangePicker from '$lib/components/TimeRangePicker.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import PatternTable from './PatternTable.svelte';
  import { countText, summaryText } from './patterns-model';

  interface Props {
    q: string;
    projectIds: string[];
    from: Date;
    to: Date;
    load?: (request: PatternsRequest, signal: AbortSignal) => Promise<PatternsResponse>;
    onShowLogs: (query: string, window?: { from: string; to: string }) => void;
    onExclude: (clause: string) => void;
    onCreateAlert: (query: string) => void;
  }

  let {
    q,
    projectIds,
    from,
    to,
    load = (request, signal) => getLogPatterns(get(authStore).token, request, signal),
    onShowLogs,
    onExclude,
    onCreateAlert,
  }: Props = $props();

  const DAY_MS = 86_400_000;

  let compare = $state<PatternComparison | 'none'>('previous');
  let custom = $state.raw<TimeRangeValue>({ kind: 'preset', preset: '24h' });
  let result = $state.raw<PatternsResponse | null>(null);
  let failure = $state.raw<PatternsError | Error | null>(null);
  let loading = $state(true);
  let attempt = $state(0);
  /** The search the shown result belongs to: a refresh of it keeps it on screen. */
  let shownKey = '';

  const span = $derived(to.getTime() - from.getTime());
  const options = $derived([
    { value: 'none', label: 'Nothing' },
    { value: 'previous', label: 'Previous period' },
    { value: 'day', label: 'Same time yesterday', disabled: span > DAY_MS },
    { value: 'week', label: 'Same time last week', disabled: span > 7 * DAY_MS },
    { value: 'custom', label: 'Chosen range' },
  ]);
  /** A comparison the window cannot have falls back to the previous period. */
  const effective = $derived(options.find((o) => o.value === compare)?.disabled ? 'previous' : compare);

  function choose(value: string) {
    // A chosen range starts from the previous period, to be moved from there.
    if (value === 'custom') {
      custom = { kind: 'custom', from: new Date(from.getTime() - span).toISOString(), to: from.toISOString() };
    }
    compare = value as PatternComparison | 'none';
  }

  const request = $derived.by((): PatternsRequest => {
    const base: PatternsRequest = {
      projectId: projectIds,
      ...(q ? { q } : {}),
      from: from.toISOString(),
      to: to.toISOString(),
    };
    if (effective === 'none') return base;
    if (effective !== 'custom') return { ...base, compare: effective };
    const range = resolveRange(custom);
    return { ...base, compare: 'custom', compareFrom: range.from.toISOString(), compareTo: range.to.toISOString() };
  });

  $effect(() => {
    const next = request;
    void attempt;
    const key = JSON.stringify([next.projectId, next.q, next.compare]);
    const controller = new AbortController();
    loading = true;
    failure = null;
    untrack(() => {
      if (key !== shownKey) result = null;
    });
    load(next, controller.signal).then(
      (response) => {
        if (controller.signal.aborted) return;
        result = response;
        shownKey = key;
        loading = false;
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        result = null;
        failure = error instanceof Error ? error : new Error('Could not load patterns');
        loading = false;
      },
    );
    return () => controller.abort();
  });

  const timedOut = $derived(failure instanceof PatternsError && failure.timedOut);
  const comparisonNote = $derived.by(() => {
    const comparison = result?.comparison;
    if (!comparison) return null;
    if (comparison.status === 'not_enough_data' && comparison.partial) {
      return 'The other period is only partly covered by data (new project or past the retention), so changes are not shown.';
    }
    if (comparison.status === 'not_enough_data') {
      return `Too few logs to compare: ${countText(comparison.total, !comparison.totalEstimated)} in the other period.`;
    }
    if (comparison.status === 'incomplete') {
      return 'The comparison did not finish in time. Narrow the time range to see changes.';
    }
    if (comparison.windowed) {
      return result!.patterns.some((pattern) => pattern.change)
        ? 'Changes are shown only for patterns spread evenly over the period; new and gone patterns cannot be told at this size. Add a filter or pick a shorter range to compare them all.'
        : 'This period is too large to compare: logs were read from time windows. Add a filter or pick a shorter range.';
    }
    return `Compared with ${countText(comparison.total, !comparison.totalEstimated)} logs.`;
  });
</script>

<section aria-label="Patterns" aria-busy={loading} class="space-y-3">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <p class="text-sm text-muted-foreground">{result ? summaryText(result) : 'Patterns'}</p>
    <div class="flex flex-wrap items-center gap-2">
      <label for="patterns-compare" class="text-sm text-muted-foreground">Compare with</label>
      <SelectField
        id="patterns-compare"
        size="sm"
        class="w-48"
        {options}
        value={effective}
        onValueChange={choose}
      />
      {#if effective === 'custom'}
        <TimeRangePicker value={custom} onValueChange={(value) => (custom = value)} />
      {/if}
    </div>
  </div>

  {#if failure}
    <EmptyState
      variant="error"
      title={timedOut ? 'The patterns took too long' : 'Could not load patterns'}
      description={failure.message}
    >
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={() => (attempt += 1)}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if !result}
    <div role="status" class="min-h-[70vh] space-y-2">
      <span class="text-sm text-muted-foreground">Grouping a sample of the logs...</span>
      {#each [1, 2, 3, 4, 5] as row (row)}
        <Skeleton class="h-9 w-full" />
      {/each}
    </div>
  {:else if result.patterns.length === 0}
    <EmptyState
      variant="no-results"
      title="No logs to group"
      description="Nothing matches this search in the time range. Try a wider range or a simpler query."
    />
  {:else}
    {#if comparisonNote}
      <p class="text-xs text-muted-foreground">{comparisonNote}</p>
    {/if}
    {#if result.truncated}
      <p class="text-xs text-warning-text">Grouping stopped at its time limit. The logs it did not reach are in Other.</p>
    {/if}
    {#if result.windowed}
      <p class="text-xs text-muted-foreground">
        Logs were read from time windows spread over the range: short bursts can be missed.
      </p>
    {/if}
    {#if result.total === 0}
      <p class="text-sm">Nothing logged in this period. Below is what the other period logged.</p>
    {/if}
    {#if !result.exact}
      <p class="text-xs text-muted-foreground">Counts marked ~ are estimates from a random sample.</p>
    {/if}
    <PatternTable {result} {onShowLogs} {onExclude} {onCreateAlert} />
  {/if}
</section>
