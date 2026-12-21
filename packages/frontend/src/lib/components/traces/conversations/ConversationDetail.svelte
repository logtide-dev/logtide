<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { tracesAPI, type ConversationTurn, type ConversationTurnsResponse } from '$lib/api/traces';
  import { createLatest } from '$lib/utils/latest';
  import { keyboardList } from '$lib/utils/page-shortcuts';
  import CopyButton from '$lib/components/app/CopyButton.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { formatDuration } from '../format';
  import ConversationTurnCard from './ConversationTurnCard.svelte';
  import { AI_PRICES_URL, costExplanation, costLabel } from '../cost';
  import { fromStart } from './conversation-start';

  interface Props {
    /** Projects to read the conversation from (already expanded: never empty). */
    projectIds: string[];
    /** Names for the project label of each turn. */
    projects?: { id: string; name: string }[];
    conversationId: string;
    range: { from: string; to: string };
    /** For the Retry button of the error state; the page's refresh control does the rest. */
    onRefresh: () => void;
    /** True while the conversation loads, so the page's refresh control can spin. */
    loading?: boolean;
  }

  let { projectIds, projects = [], conversationId, range, onRefresh, loading = $bindable(true) }: Props = $props();

  const PAGE_SIZE = 20;

  let data = $state.raw<ConversationTurnsResponse | null>(null);
  let turns = $state.raw<ConversationTurn[]>([]);
  let loadingMore = $state(false);
  let error = $state<string | null>(null);
  let moreError = $state<string | null>(null);
  const guard = createLatest();

  const fmt = (n: number) => n.toLocaleString('en-US');
  const message = (e: unknown) => (e instanceof Error ? e.message : 'Could not load the conversation');

  $effect(() => {
    const r = range;
    untrack(() => void load(r));
  });

  async function load(r: { from: string; to: string }) {
    const isCurrent = guard.begin();
    loading = true;
    loadingMore = false;
    error = null;
    moreError = null;
    try {
      const result = await tracesAPI.getConversationTurns({ projectId: projectIds, id: conversationId, ...fromStart(projectIds, conversationId, r), limit: PAGE_SIZE, offset: 0 });
      if (!isCurrent()) return;
      data = result;
      turns = result.turns;
    } catch (e) {
      if (!isCurrent()) return;
      data = null;
      turns = [];
      error = message(e);
    } finally {
      if (isCurrent()) loading = false;
    }
  }

  async function loadMore() {
    const isCurrent = guard.begin();
    loadingMore = true;
    moreError = null;
    try {
      const result = await tracesAPI.getConversationTurns({ projectId: projectIds, id: conversationId, ...range, from: data?.summary.firstAt ?? range.from, limit: PAGE_SIZE, offset: turns.length });
      if (!isCurrent()) return;
      // A turn is a trace of one project: the same trace id can be in two.
      const known = new Set(turns.map(turnKey));
      turns = [...turns, ...result.turns.filter((t) => !known.has(turnKey(t)))];
    } catch (e) {
      if (isCurrent()) moreError = message(e);
    } finally {
      if (isCurrent()) loadingMore = false;
    }
  }

  const turnKey = (t: { projectId: string; traceId: string }) => `${t.projectId}:${t.traceId}`;
  const names = $derived(new Map(projects.map((p) => [p.id, p.name])));
  // The label is useful only once the conversation really spans several projects.
  const showProject = $derived(new Set(turns.map((t) => t.projectId)).size > 1);

  const slowest = $derived(Math.max(1, ...turns.map((t) => t.durationMs)));
  const median = $derived.by(() => {
    const sorted = turns.map((t) => t.durationMs).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
  });

  async function jump(key: string) {
    await tick();
    const el = document.querySelector<HTMLElement>(`[data-turn="${CSS.escape(key)}"]`);
    el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    el?.focus({ preventScroll: true });
  }
</script>

{#snippet fact(label: string, value: string, title?: string, tone?: string)}
  <div {title}>
    <dt class="text-xs text-muted-foreground">{label}</dt>
    <dd class="text-lg font-semibold tabular-nums {tone ?? ''}">{value}</dd>
  </div>
{/snippet}

{#if error}
  <EmptyState variant="error" title="Could not load the conversation" description={error}>
    {#snippet actions()}
      <Button variant="outline" size="sm" onclick={onRefresh}>Retry</Button>
    {/snippet}
  </EmptyState>
{:else if loading && !data}
  <div class="space-y-4" aria-busy="true">
    {#each [0, 1, 2] as i (i)}<div class="h-32 animate-pulse rounded-lg border bg-muted/40"></div>{/each}
  </div>
{:else if data && data.total === 0}
  <EmptyState
    variant="no-results"
    title="No turns in this range"
    description="Try a longer time range. The conversation may also belong to another project."
  />
{:else if data}
  {@const s = data.summary}
  <section aria-label="Summary" class="mb-4 rounded-lg border bg-card p-4 text-card-foreground">
    <div class="mb-3 flex flex-wrap items-center gap-2">
      <span class="min-w-0 break-all font-mono text-sm font-medium">{conversationId}</span>
      <CopyButton value={conversationId} ariaLabel="Copy conversation id" tooltip="Copy conversation id" />
      <span class="ml-auto text-xs text-muted-foreground"><Timestamp value={s.firstAt} precision="second" /> to <Timestamp value={s.lastAt} precision="second" /></span>
    </div>
    <dl class="flex flex-wrap gap-x-10 gap-y-3">
      {@render fact('Turns', fmt(s.turns))}
      {@render fact('Model calls', fmt(s.calls))}
      {@render fact('Input tokens', fmt(s.inputTokens))}
      {@render fact('Output tokens', fmt(s.outputTokens))}
      {@render fact('Cost', costLabel(s.cost), costExplanation(s.cost) || undefined)}
      {#if median !== null}
        {@render fact('Median turn', formatDuration(median), turns.length < data.total ? 'Of the turns loaded below' : undefined)}
      {/if}
      {@render fact('Errors', fmt(s.errors), undefined, s.errors > 0 ? 'text-destructive-text' : '')}
    </dl>
    {#if s.cost && costExplanation(s.cost)}
      <p class="mt-3 text-xs text-muted-foreground" data-testid="cost-reason">
        {costExplanation(s.cost)}
        {#if s.cost.missingModels.length > 0}<a href={AI_PRICES_URL} class="text-primary-text hover:underline">Set price</a>{/if}
      </p>
    {/if}
    {#if s.sampled}
      <p class="mt-3 text-xs text-muted-foreground">This project samples its traces, so some turns were not stored.</p>
    {/if}
    {#if turns.length > 1}
      <div class="mt-4">
        <p class="mb-1 text-xs text-muted-foreground">Duration of each turn</p>
        <div class="flex h-14 items-end gap-0.5">
          {#each turns as turn (turnKey(turn))}
            <button
              type="button"
              class="group flex h-full min-w-1 max-w-8 flex-1 items-end rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Turn {turn.index}, {formatDuration(turn.durationMs)}{turn.errors > 0 ? ', with errors' : ''}"
              title="Turn {turn.index}: {formatDuration(turn.durationMs)}"
              onclick={() => jump(turnKey(turn))}
            >
              <span
                class="block w-full rounded-sm group-hover:opacity-100 {turn.errors > 0 ? 'bg-destructive' : 'bg-primary'} opacity-70"
                style="height: {Math.max(6, (turn.durationMs / slowest) * 100)}%"
              ></span>
            </button>
          {/each}
        </div>
      </div>
    {/if}
  </section>

  <ol class="space-y-4 {loading ? 'opacity-60' : ''}" aria-label="Turns" {@attach keyboardList()}>
    {#each turns as turn (turnKey(turn))}
      <ConversationTurnCard {turn} projectName={showProject ? (names.get(turn.projectId) ?? turn.projectId) : null} />
    {/each}
  </ol>

  {#if turns.length < data.traceIds.length}
    <div class="mt-4 flex flex-col items-center gap-2">
      {#if moreError}<p role="alert" class="text-sm text-destructive-text">{moreError}</p>{/if}
      <Button variant="outline" disabled={loadingMore || loading} onclick={loadMore}>
        {loadingMore ? 'Loading' : `Show more turns (${fmt(data.traceIds.length - turns.length)} left)`}
      </Button>
    </div>
  {/if}
{/if}
