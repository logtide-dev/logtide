<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import { page } from '$app/state';
  import Search from '@lucide/svelte/icons/search';
  import { tracesAPI, type ConversationRow, type ConversationSortBy } from '$lib/api/traces';
  import { createLatest } from '$lib/utils/latest';
  import { rememberStarts } from './conversation-start';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn, DataTableSort } from '$lib/components/app/data-table';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { conversationUrl } from './conversation-links';
  import CostValue from '../CostValue.svelte';
  import { AI_PRICES_URL, costExplanation } from '../cost';

  interface Props {
    /** Projects to list from (already expanded: never empty). */
    projectIds: string[];
    projects?: { id: string; name: string }[];
    range: { from: string; to: string };
    /** For the Retry button of the error state; the page's refresh control does the rest. */
    onRefresh: () => void;
    /** True while the list loads, so the page's refresh control can spin. */
    loading?: boolean;
  }

  let { projectIds, projects = [], range, onRefresh, loading = $bindable(true) }: Props = $props();

  const PAGE_SIZE = 50;

  let draft = $state('');
  let q = $state('');
  let offset = $state(0);
  let sort = $state<DataTableSort | undefined>({ key: 'lastAt', dir: 'desc' });

  let rows = $state.raw<ConversationRow[]>([]);
  let total = $state(0);
  let error = $state<string | null>(null);
  const guard = createLatest();

  const fmt = (n: number) => n.toLocaleString('en-US');
  const names = $derived(new Map(projects.map((p) => [p.id, p.name])));
  const projectsOf = (row: ConversationRow) => row.projectIds.map((id) => names.get(id) ?? id).join(', ');
  // The project is worth a line only when more than one is being read.
  const showProjects = $derived(projectIds.length > 1);
  // One line under the table names what the costs of the page are missing.
  const unpriced = $derived([...new Set(rows.flatMap((r) => r.cost?.missingModels ?? []))]);

  function search() {
    if (draft.trim() === q) return;
    q = draft.trim();
    offset = 0;
  }

  // A new order, project or range starts from the first page.
  let shown = '';
  $effect(() => {
    const key = JSON.stringify([projectIds, range, sort]);
    untrack(() => {
      if (key !== shown) offset = 0;
      shown = key;
    });
  });

  $effect(() => {
    const query = {
      projectId: projectIds,
      ...range,
      q: q || undefined,
      sortBy: sort?.key as ConversationSortBy | undefined,
      sortOrder: sort?.dir,
      limit: PAGE_SIZE,
      offset,
    };
    untrack(() => void load(query));
  });

  async function load(query: Parameters<typeof tracesAPI.getConversations>[0]) {
    const isCurrent = guard.begin();
    loading = true;
    error = null;
    try {
      const result = await tracesAPI.getConversations(query);
      if (!isCurrent()) return;
      rows = result.conversations;
      rememberStarts(query.from, rows);
      total = result.total;
    } catch (e) {
      if (!isCurrent()) return;
      rows = [];
      total = 0;
      error = e instanceof Error ? e.message : 'Could not load the conversations';
    } finally {
      if (isCurrent()) loading = false;
    }
  }

  // svelte-check sees two copies of the Snippet type, as in the other tables.
  const mobileSnippet = mobileRow as unknown as Snippet<[ConversationRow]>;

  const columns: DataTableColumn<ConversationRow>[] = [
    { key: 'conversation', header: 'Conversation', cell: asCell(conversationCell) },
    { key: 'turns', header: 'Turns', sortable: true, class: 'w-24 text-right tabular-nums', cell: asCell(turnsCell) },
    { key: 'calls', header: 'Model calls', class: 'w-28 text-right tabular-nums', cell: asCell(callsCell) },
    { key: 'tokens', header: 'Tokens', sortable: true, class: 'w-32 text-right tabular-nums', cell: asCell(tokensCell) },
    { key: 'cost', header: 'Cost', class: 'w-28 text-right tabular-nums', cell: asCell(costCell) },
    { key: 'errors', header: 'Errors', sortable: true, class: 'w-24 text-right tabular-nums', cell: asCell(errorsCell) },
    { key: 'lastAt', header: 'Last activity', sortable: true, class: 'w-44 whitespace-nowrap', cell: asCell(lastCell) },
  ];

  function asCell(snippet: unknown): DataTableColumn<ConversationRow>['cell'] {
    return snippet as DataTableColumn<ConversationRow>['cell'];
  }
</script>

{#snippet conversationCell(row: ConversationRow)}
  <a href={conversationUrl(page.url, row.id, row.projectIds)} class="block min-w-0 max-w-[36rem] rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <span class="block truncate text-sm {row.preview ? '' : 'text-muted-foreground'}">{row.preview ?? 'No message recorded'}</span>
    <span class="block truncate font-mono text-[11px] text-muted-foreground" title={row.id}>{row.id}</span>
    {#if showProjects && row.projectIds.length > 0}
      <span class="block truncate text-[11px] text-muted-foreground" data-testid="conversation-projects">{projectsOf(row)}</span>
    {/if}
  </a>
{/snippet}
{#snippet turnsCell(row: ConversationRow)}{fmt(row.turns)}{row.sampled ? '+' : ''}{/snippet}
{#snippet callsCell(row: ConversationRow)}{fmt(row.calls)}{/snippet}
{#snippet tokensCell(row: ConversationRow)}
  <span title="{fmt(row.inputTokens)} in, {fmt(row.outputTokens)} out">{fmt(row.inputTokens + row.outputTokens)}</span>
{/snippet}
{#snippet costCell(row: ConversationRow)}<CostValue cost={row.cost} />{/snippet}
{#snippet errorsCell(row: ConversationRow)}
  <span class={row.errors > 0 ? 'font-medium text-destructive-text' : 'text-muted-foreground'}>{fmt(row.errors)}</span>
{/snippet}
{#snippet lastCell(row: ConversationRow)}<Timestamp value={row.lastAt} relative />{/snippet}

{#snippet mobileRow(row: ConversationRow)}
  {@render conversationCell(row)}
  <p class="mt-1 flex flex-wrap gap-x-3 text-xs tabular-nums text-muted-foreground">
    <span>{fmt(row.turns)} {row.turns === 1 ? 'turn' : 'turns'}</span>
    <span>{fmt(row.inputTokens + row.outputTokens)} tokens</span>
    {#if row.cost && (row.cost.usd !== null || row.cost.missingModels.length > 0)}<CostValue cost={row.cost} />{/if}
    {#if row.errors > 0}<span class="text-destructive-text">{fmt(row.errors)} {row.errors === 1 ? 'error' : 'errors'}</span>{/if}
    <Timestamp value={row.lastAt} relative />
  </p>
{/snippet}

<form
  class="mb-4 max-w-xl"
  onsubmit={(e) => {
    e.preventDefault();
    search();
  }}
>
  <div class="relative">
    <Search class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
    <Input
      {@attach shortcutKey(PAGE_KEYS.search, 'Search conversations')}
      type="search"
      class="h-9 pl-9 max-md:h-11"
      placeholder="Search by conversation id, Enter"
      aria-label="Search conversations"
      maxlength={200}
      bind:value={draft}
      onblur={search}
    />
  </div>
</form>

{#if error}
  <EmptyState variant="error" title="Could not load the conversations" description={error}>
    {#snippet actions()}
      <Button variant="outline" size="sm" onclick={onRefresh}>Retry</Button>
    {/snippet}
  </EmptyState>
{:else if !loading && total === 0 && !q}
  <EmptyState
    variant="setup"
    title="No conversations in this range"
    description="A conversation shows here when the spans of your assistant carry gen_ai.conversation.id. Each trace with the same id is one turn."
  />
{:else}
  <section aria-label="Results" class="rounded-lg border bg-card text-card-foreground">
    <div class="flex min-h-12 items-center gap-3 border-b px-3 py-2 text-sm">
      <span class="font-medium tabular-nums">{fmt(total)} {total === 1 ? 'conversation' : 'conversations'}</span>
    </div>
    <div class="p-3">
      <DataTable
        {columns}
        {rows}
        rowKey={(r) => r.id}
        loading={loading && rows.length === 0}
        bind:sort
        rowHref={(r) => conversationUrl(page.url, r.id, r.projectIds)}
        mobileRow={mobileSnippet}
        dense
        framed
      >
        {#snippet empty()}No conversation id contains "{q}"{/snippet}
      </DataTable>
      {#if unpriced.length > 0}
        <p class="mt-2 text-xs text-muted-foreground" data-testid="cost-reason">
          {costExplanation({ usd: null, partial: true, missingModels: unpriced, unpricedTokens: false, missingUsage: false, sampled: false, cacheOutsideInput: false })}
          <a href={AI_PRICES_URL} class="text-primary-text hover:underline">Set price</a>
        </p>
      {/if}
      {#if rows.some((r) => r.sampled)}
        <p class="mt-2 text-xs text-muted-foreground">+ This project samples its traces, so some turns were not stored.</p>
      {/if}
      {#if total > PAGE_SIZE}
        <div class="mt-3 flex items-center justify-end gap-2 text-sm">
          <span class="tabular-nums text-muted-foreground">{fmt(offset + 1)} to {fmt(Math.min(offset + PAGE_SIZE, total))} of {fmt(total)}</span>
          <Button variant="outline" size="sm" disabled={offset === 0 || loading} onclick={() => (offset = Math.max(0, offset - PAGE_SIZE))}>Previous</Button>
          <Button variant="outline" size="sm" disabled={offset + PAGE_SIZE >= total || loading} onclick={() => (offset += PAGE_SIZE)}>Next</Button>
        </div>
      {/if}
    </div>
  </section>
{/if}
