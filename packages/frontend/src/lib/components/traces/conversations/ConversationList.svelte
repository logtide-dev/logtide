<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { scopeStore } from '$lib/stores/scope';
  import { SelectField } from '$lib/components/ui/select';
  import { readListState, writeListState, type ConversationListState } from './list-url';
  import Search from '@lucide/svelte/icons/search';
  import { tracesAPI, type ConversationFilters, type ConversationRow, type ConversationSortBy } from '$lib/api/traces';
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

  // The search, the filters, the order and the page live in the address bar, so
  // a reload or Back finds the list as it was.
  const view = $derived(readListState(page.url));
  const stateKey = $derived(JSON.stringify(view));
  const offset = $derived((view.page - 1) * PAGE_SIZE);
  const filtered = $derived(view.q !== '' || view.service !== '' || view.model !== '' || view.errorsOnly);

  let draft = $state('');
  // Follows the URL, also on Back.
  $effect(() => {
    const q = view.q;
    untrack(() => (draft = q));
  });

  function patch(next: Partial<ConversationListState>) {
    goto(writeListState(page.url, next), { replaceState: true, keepFocus: true, noScroll: true });
  }

  let rows = $state.raw<ConversationRow[]>([]);
  let total = $state(0);
  let totalAtLeast = $state(false);
  let messagesSearched = $state<number | null>(null);
  let idMatchesCapped = $state<number | null>(null);
  // The load under way, so that the refresh control can wait for it.
  let current: Promise<void> = Promise.resolve();
  export function pending(): Promise<void> {
    return current;
  }
  let error = $state<string | null>(null);
  const guard = createLatest();

  const fmt = (n: number) => n.toLocaleString('en-US');
  const names = $derived(new Map(projects.map((p) => [p.id, p.name])));
  const projectsOf = (row: ConversationRow) => row.projectIds.map((id) => names.get(id) ?? id).join(', ');
  // The project is worth a line only when more than one is being read.
  const showProjects = $derived(projectIds.length > 1);
  // One line under the table names what the costs of the page are missing.
  const unpriced = $derived([...new Set(rows.flatMap((r) => r.cost?.missingModels ?? []))]);

  // What to say of a search that found nothing where it could look.
  const noMatch = $derived(
    messagesSearched ? `No match in the ${fmt(messagesSearched)} most recent conversations` : 'No match where it could be searched',
  );

  function search() {
    if (draft.trim() === view.q) return;
    patch({ q: draft.trim() });
  }

  // Another project or time range starts from the first page.
  let shownScope: string | null = null;
  $effect(() => {
    const key = JSON.stringify([projectIds, $scopeStore.range]);
    untrack(() => {
      if (shownScope !== null && key !== shownScope && view.page > 1) patch({ page: 1 });
      shownScope = key;
    });
  });

  // What the list can be filtered by; without it the filters only offer the value already chosen.
  let choices = $state.raw<ConversationFilters>({ services: [], models: [] });
  const choicesGuard = createLatest();
  // Read again for other projects or another range, not at every refresh.
  let choicesFor = '';
  $effect(() => {
    const key = JSON.stringify([projectIds, $scopeStore.range]);
    const query = { projectId: projectIds, ...range };
    untrack(() => {
      if (key === choicesFor) return;
      choicesFor = key;
      void loadChoices(query);
    });
  });
  async function loadChoices(query: { projectId: string[]; from: string; to: string }) {
    const isCurrent = choicesGuard.begin();
    try {
      const result = await tracesAPI.getConversationFilters(query);
      if (isCurrent()) choices = result;
    } catch {
      if (isCurrent()) choices = { services: [], models: [] };
    }
  }
  const options = (all: string, values: string[], chosen: string) => [
    { value: '', label: all },
    ...(chosen && !values.includes(chosen) ? [chosen, ...values] : values).map((v) => ({ value: v, label: v })),
  ];

  $effect(() => {
    void stateKey;
    const query = { projectId: projectIds, ...range };
    untrack(() => (current = load({
      ...query,
      q: view.q || undefined,
      hasService: view.service || undefined,
      model: view.model || undefined,
      hasErrors: view.errorsOnly || undefined,
      sortBy: view.sortBy,
      sortOrder: view.sortOrder,
      limit: PAGE_SIZE,
      offset,
    })));
  });

  async function load(query: Parameters<typeof tracesAPI.getConversations>[0]) {
    const isCurrent = guard.begin();
    loading = true;
    error = null;
    try {
      const result = await tracesAPI.getConversations(query);
      if (!isCurrent()) return;
      rows = result.conversations;
      // Filters narrow what a conversation is matched on, never its numbers: the start still holds.
      rememberStarts(query.from, rows);
      total = result.total;
      totalAtLeast = result.totalAtLeast === true;
      messagesSearched = result.messagesSearched ?? null;
      idMatchesCapped = result.idMatchesCapped ?? null;
      // A link to a page past the end shows the last one.
      if (rows.length === 0 && total > 0 && view.page > 1) patch({ page: Math.ceil(total / PAGE_SIZE) });
    } catch (e) {
      if (!isCurrent()) return;
      rows = [];
      total = 0;
      totalAtLeast = false;
      messagesSearched = null;
      idMatchesCapped = null;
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
    { key: 'calls', header: 'Model calls', sortable: true, class: 'w-28 text-right tabular-nums', cell: asCell(callsCell) },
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
  <a href={conversationUrl(page.url, row.id, row.projectIds)} class="block min-w-0 max-w-[18rem] max-md:max-w-none xl:max-w-[24rem] 2xl:max-w-[36rem] rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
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
{#snippet lastCell(row: ConversationRow)}<Timestamp value={row.lastAt} />{/snippet}

{#snippet mobileRow(row: ConversationRow)}
  {@render conversationCell(row)}
  <p class="mt-1 flex flex-wrap gap-x-3 text-xs tabular-nums text-muted-foreground">
    <span>{fmt(row.turns)} {row.turns === 1 ? 'turn' : 'turns'}</span>
    <span>{fmt(row.inputTokens + row.outputTokens)} tokens</span>
    {#if row.cost && (row.cost.usd !== null || row.cost.missingModels.length > 0)}<CostValue cost={row.cost} />{/if}
    {#if row.errors > 0}<span class="text-destructive-text">{fmt(row.errors)} {row.errors === 1 ? 'error' : 'errors'}</span>{/if}
    <Timestamp value={row.lastAt} />
  </p>
{/snippet}

<div class="mb-4 flex flex-wrap items-center gap-2">
<form
  class="min-w-64 flex-1"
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
      placeholder="Search the first message or the id, Enter"
      aria-label="Search conversations"
      maxlength={200}
      bind:value={draft}
      onblur={search}
    />
  </div>
</form>
  <SelectField
    class="w-44 max-md:h-11 max-md:flex-1"
    aria-label="Filter by service"
    value={view.service}
    onValueChange={(service) => patch({ service })}
    options={options('All services', choices.services, view.service)}
  />
  <SelectField
    class="w-48 max-md:h-11 max-md:flex-1"
    aria-label="Filter by model"
    value={view.model}
    onValueChange={(model) => patch({ model })}
    options={options('All models', choices.models, view.model)}
  />
  <SelectField
    class="w-40 max-md:h-11 max-md:flex-1"
    aria-label="Filter by errors"
    value={view.errorsOnly ? '1' : ''}
    onValueChange={(v) => patch({ errorsOnly: v === '1' })}
    options={[{ value: '', label: 'All conversations' }, { value: '1', label: 'With errors' }]}
  />
  {#if choices.modelsFrom || choices.servicesCapped}
    <p class="w-full text-xs text-muted-foreground" data-testid="filters-note">
      {#if choices.modelsFrom}The models listed are those of the last 7 days of the range.{/if}
      {#if choices.servicesCapped}Only the busiest services are listed.{/if}
    </p>
  {/if}
</div>

{#if error}
  <EmptyState variant="error" title="Could not load the conversations" description={error}>
    {#snippet actions()}
      <Button variant="outline" size="sm" onclick={onRefresh}>Retry</Button>
    {/snippet}
  </EmptyState>
{:else if !loading && total === 0 && !filtered}
  <EmptyState
    variant="setup"
    title="No conversations in this range"
    description="A conversation shows here when the spans of your assistant carry gen_ai.conversation.id. Each trace with the same id is one turn."
  />
{:else}
  <section aria-label="Results" class="rounded-lg border bg-card text-card-foreground">
    <div class="flex min-h-12 items-center gap-3 border-b px-3 py-2 text-sm">
      <span class="font-medium tabular-nums">
        {#if loading && rows.length === 0}
          Loading conversations
        {:else if totalAtLeast && total === 0}
          {noMatch}
        {:else}
          {totalAtLeast ? 'At least ' : ''}{fmt(total)} {total === 1 ? 'conversation' : 'conversations'}
        {/if}
      </span>
    </div>
    {#if messagesSearched !== null}
      <p class="border-b px-3 py-2 text-xs text-muted-foreground" data-testid="search-capped">
        {#if messagesSearched === 0}
          First messages could not be searched in time, only ids were. Narrow the time range and search again.
        {:else}
          First messages were searched, and matches sorted, among the {fmt(messagesSearched)} most recently active conversations only. Narrow the time range to search the rest.
        {/if}
      </p>
    {/if}
    {#if idMatchesCapped !== null}
      <p class="border-b px-3 py-2 text-xs text-muted-foreground" data-testid="ids-capped">
        More ids match than are read: they are sorted among the {fmt(idMatchesCapped)} most recently active only.
      </p>
    {/if}
    <div class="p-3">
      <DataTable
        {columns}
        {rows}
        rowKey={(r) => r.id}
        loading={loading && rows.length === 0}
        bind:sort={() => ({ key: view.sortBy, dir: view.sortOrder }), (next) => patch(next ? { sortBy: next.key as ConversationSortBy, sortOrder: next.dir } : { sortBy: 'lastAt', sortOrder: 'desc' })}
        rowHref={(r) => conversationUrl(page.url, r.id, r.projectIds)}
        mobileRow={mobileSnippet}
        mobileSkeletonClass="h-24"
        dense
        framed
      >
        {#snippet empty()}{totalAtLeast ? noMatch : view.q ? `No conversation has "${view.q}" in its first message or id` : 'No conversation matches these filters'}{/snippet}
      </DataTable>
      {#if unpriced.length > 0}
        <p class="mt-2 text-xs text-muted-foreground" data-testid="cost-reason">
          {costExplanation({ usd: null, partial: true, missingModels: unpriced, unpricedTokens: false, missingUsage: false, sampled: false, cacheOutsideInput: false })}
          <a href={AI_PRICES_URL} class="text-primary-text underline underline-offset-2">Set price</a>
        </p>
      {/if}
      {#if rows.some((r) => r.sampled)}
        <p class="mt-2 text-xs text-muted-foreground">+ This project samples its traces, so some turns were not stored.</p>
      {/if}
      {#if total > PAGE_SIZE}
        <div class="mt-3 flex items-center justify-end gap-2 text-sm">
          <span class="tabular-nums text-muted-foreground">{fmt(offset + 1)} to {fmt(Math.min(offset + PAGE_SIZE, total))} of {fmt(total)}</span>
          <Button variant="outline" size="sm" disabled={offset === 0 || loading} onclick={() => patch({ page: view.page - 1 })}>Previous</Button>
          <Button variant="outline" size="sm" disabled={offset + PAGE_SIZE >= total || loading} onclick={() => patch({ page: view.page + 1 })}>Next</Button>
        </div>
      {/if}
    </div>
  </section>
{/if}
