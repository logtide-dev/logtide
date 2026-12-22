<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import TurnPosition from './conversations/TurnPosition.svelte';
  import { goto } from '$app/navigation';
  import type { TraceRecord } from '$lib/api/traces';
  import { compareUrl } from '$lib/utils/trace-links';
  import { missingParentIds } from '$lib/utils/trace-analysis';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import CopyButton from '$lib/components/app/CopyButton.svelte';
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import type { AutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import IconTip from '$lib/components/app/IconTip.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import GitCompare from '@lucide/svelte/icons/git-compare';
  import BellPlus from '@lucide/svelte/icons/bell-plus';
  import FileText from '@lucide/svelte/icons/file-text';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import SpanBadge from './SpanBadge.svelte';
  import CompareDialog from './CompareDialog.svelte';
  import ServiceStrip from './ServiceStrip.svelte';
  import { spanBadges } from './span-semantics';
  import { formatDuration } from './format';
  import { describeSkew } from '$lib/utils/clock-skew';
  import { createSpanRanks } from './span-rank.svelte';
  import { spanAlertFromTrace, type CreateAlertSeed } from '$lib/components/alerts/span/span-alert-model';
  import type { TraceViewState } from './trace-view-state.svelte';

  interface Props {
    state: TraceViewState;
    trace: TraceRecord;
    projectId: string;
    listHref: string;
    shareLink: string;
    logsHref: string;
    /** The page's "vs same operation" rank helper, shared with the span panel; the header makes its own without it. */
    ranks?: ReturnType<typeof createSpanRanks>;
    /** Inside the peek sheet: no back button and no breadcrumb, the sheet owns the way out. */
    embedded?: boolean;
    /** Opens the span alert dialog for the root operation; without it the header offers no alert. */
    onCreateAlert?: (seed: CreateAlertSeed) => void;
    /** The AI conversation this trace is a turn of. */
    conversationId?: string | null;
    /** The page's refresh control; the peek sheet leaves it out. */
    refresh?: AutoRefresh;
    refreshBusy?: boolean;
  }

  let { state: view, trace, projectId, listHref, shareLink, logsHref, ranks, embedded = false, onCreateAlert, conversationId = null, refresh, refreshBusy = false }: Props = $props();

  let compareOpen = $state(false);

  function compareWith(otherId: string) {
    compareOpen = false;
    void goto(compareUrl(trace.trace_id, otherId, projectId));
  }

  const ownRanks = createSpanRanks(
    () => projectId,
    () => trace.start_time,
  );
  const rankHelper = $derived(ranks ?? ownRanks);

  // The root with the longest duration, the same one the critical path walks.
  const root = $derived.by(() => {
    let best: (typeof view.roots)[number] | null = null;
    let bestDuration = -1;
    for (const candidate of view.roots) {
      const d = view.timings.get(candidate.span_id)?.duration ?? -1;
      if (d > bestDuration) {
        best = candidate;
        bestDuration = d;
      }
    }
    return best;
  });

  const operation = $derived(root?.operation_name ?? trace.root_operation_name ?? '');
  const service = $derived(root?.service_name ?? trace.root_service_name ?? trace.service_name);
  const badges = $derived(root ? spanBadges(root) : []);
  const failed = $derived(root ? root.status_code === 'ERROR' : trace.error);

  function createAlert() {
    if (!projectId || !onCreateAlert) return;
    const seed = spanAlertFromTrace(
      {
        root_service_name: root?.service_name ?? trace.root_service_name,
        root_operation_name: root?.operation_name ?? trace.root_operation_name,
      },
      projectId
    );
    onCreateAlert({ ...seed, current: null });
  }

  const rank = $derived(operation ? rankHelper.rankFor(service, operation, root?.duration_ms ?? trace.duration_ms) : null);

  // With clock skew corrected the stored trace duration is wrong (it spans the skew): use the adjusted one.
  const skewed = $derived(view.clockSkew.count > 0);
  const displayDuration = $derived(skewed ? view.traceDuration : trace.duration_ms);
  const skewHint = $derived(
    skewed
      ? `${view.clockSkew.count} ${view.clockSkew.count === 1 ? 'span was' : 'spans were'} moved up to ${describeSkew(view.clockSkew.maxDeltaMs).replace(/ (earlier|later)$/, '')} to fit their parent: the clocks of the services disagree. Stored duration ${formatDuration(trace.duration_ms)}. Raw times are in the span details.`
      : ''
  );

  const loaded = $derived(view.timings.size);
  // The rows that are there; the summary total only when the trace was cut at the span cap.
  const spanCount = $derived(view.truncated ? view.total : loaded);
  const errorCount = $derived(view.errorIds.length);
  const missingParents = $derived(missingParentIds(view.roots).size > 0);
</script>

<header class="border-b px-4 pb-3 pt-3.5" data-testid="trace-header">
  {#if !embedded}
  <div class="mb-1.5 flex items-center gap-2">
    <IconTip label="Back to traces">
      {#snippet trigger({ props })}
        <Button {...props} variant="outline" size="icon" class="size-8 shrink-0 max-md:size-11" href={listHref} aria-label="Back to traces">
          <ArrowLeft class="size-4" aria-hidden="true" />
        </Button>
      {/snippet}
    </IconTip>
    <nav class="min-w-0 text-xs text-muted-foreground" aria-label="Breadcrumb">
      <a href={listHref} class="hover:text-foreground hover:underline" {@attach shortcutKey(PAGE_KEYS.up, 'Back to Traces')}>Traces</a>
      <span aria-hidden="true">/</span>
      <span class="break-all font-mono">{trace.trace_id}</span>
    </nav>
  </div>
  {/if}

  <div class="flex flex-wrap items-center gap-2">
    {#each badges as badge (badge.title)}
      <SpanBadge {badge} />
    {/each}
    <h1 class="min-w-0 break-all text-base font-semibold">{operation || 'Unnamed trace'}</h1>
    <span class="text-muted-foreground">{service}</span>
    <span
      class="inline-flex shrink-0 items-center rounded-[4px] px-1.5 font-mono text-[11px] font-semibold leading-[18px] {failed
        ? 'bg-destructive/[0.16] text-destructive-text'
        : 'bg-success/[0.16] text-success-text'}"
      data-testid="status-pill"
    >{failed ? 'ERROR' : 'OK'}</span>
    <div class="ml-auto flex gap-1.5 max-md:w-full max-md:flex-col">
      {#if refresh}
        <RefreshControl {refresh} busy={refreshBusy} class="max-md:[&_button]:h-11" />
      {/if}
      <Button variant="outline" size="sm" class="max-md:h-11" href={logsHref}>
        <FileText class="size-4" aria-hidden="true" />
        View logs
      </Button>
      <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => (compareOpen = true)}>
        <GitCompare class="size-4" aria-hidden="true" />
        Compare
      </Button>
      {#if onCreateAlert}
        <Button
          variant="outline"
          size="sm"
          class="max-md:h-11"
          disabled={!projectId}
          title={projectId ? undefined : 'Alerts watch one project at a time'}
          onclick={createAlert}
        >
          <BellPlus class="size-4" aria-hidden="true" />
          Create alert
        </Button>
      {/if}
      <CopyButton value={shareLink} label="Copy link" class="max-md:h-11 max-md:border" />
    </div>
  </div>

  <dl class="mt-2.5 flex flex-wrap gap-x-[22px] gap-y-2 text-xs">
    <div>
      <dt class="text-xs text-muted-foreground">Duration</dt>
      <dd class="font-mono text-[13px] font-semibold tabular-nums">
        {formatDuration(displayDuration)}
        {#if skewed}
          <span data-testid="skew-hint" class="ml-1.5 rounded-lg border border-warning/40 px-1.5 font-sans text-[10px] font-normal text-warning-text" title={skewHint}>clock skew adjusted</span>
        {/if}
      </dd>
    </div>
    {#if rank}
      <div>
        <dt class="text-xs text-muted-foreground">vs same operation</dt>
        <dd class="font-mono text-[13px] font-semibold {rank.slow ? 'text-warning-text' : ''}">{rank.text}</dd>
      </div>
    {/if}
    <div>
      <dt class="text-xs text-muted-foreground">Spans</dt>
      <dd class="font-mono text-[13px] font-semibold tabular-nums">{spanCount.toLocaleString('en-US')}</dd>
    </div>
    <div>
      <dt class="text-xs text-muted-foreground">Services</dt>
      <dd class="font-mono text-[13px] font-semibold tabular-nums">{view.shares.length.toLocaleString('en-US')}</dd>
    </div>
    <div>
      <dt class="text-xs text-muted-foreground">Errors</dt>
      <dd class="font-mono text-[13px] font-semibold tabular-nums {errorCount > 0 ? 'text-destructive-text' : ''}">{errorCount.toLocaleString('en-US')}</dd>
    </div>
    <div>
      <dt class="text-xs text-muted-foreground">Started</dt>
      <dd class="font-mono text-[13px] font-semibold tabular-nums"><Timestamp value={trace.start_time} precision="ms" /></dd>
    </div>
  </dl>

  {#if conversationId && projectId}
    <TurnPosition {conversationId} {projectId} traceId={trace.trace_id} startTime={trace.start_time} />
  {/if}

  {#if view.truncated}
    <p class="mt-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-text" role="status">
      <TriangleAlert class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>Showing the first {loaded.toLocaleString('en-US')} of {view.total.toLocaleString('en-US')} spans. Critical path, self time, the service strip and stats cover the loaded spans only.</span>
    </p>
  {:else if missingParents}
    <p class="mt-3 flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="status">
      <TriangleAlert class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>Some spans refer to a parent that is not in this trace.</span>
    </p>
  {/if}

  <ServiceStrip state={view} />
</header>

<CompareDialog open={compareOpen} {projectId} {trace} onClose={() => (compareOpen = false)} onCompare={compareWith} />
