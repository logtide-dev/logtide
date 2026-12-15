<script lang="ts">
  import * as Tabs from '$lib/components/ui/tabs';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { SelectField } from '$lib/components/ui/select';
  import { isMobile } from '$lib/stores/media-query';
  import type { TraceColorBy, TraceDock, TraceViewMode, TraceViewState } from './trace-view-state.svelte';

  interface Props {
    state: TraceViewState;
  }

  let { state: view }: Props = $props();

  const hasQuery = $derived(view.query.trim().length > 0);
  const counter = $derived(
    !hasQuery
      ? ''
      : view.matches.length === 0
        ? 'No matches'
        : view.matchIndex < 0
          ? `${view.matches.length.toLocaleString('en-US')} ${view.matches.length === 1 ? 'match' : 'matches'}`
          : `${Math.min(view.matchIndex + 1, view.matches.length).toLocaleString('en-US')} of ${view.matches.length.toLocaleString('en-US')}`
  );
  const treeView = $derived(view.view !== 'stats');

  function onSearchKey(event: KeyboardEvent) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (event.shiftKey) view.prevMatch();
    else view.nextMatch();
  }

  const chip =
    'h-7 gap-1.5 rounded-md border-border px-2 text-xs font-normal aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary-text';
</script>

<div class="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs" role="toolbar" aria-label="Trace view controls">
  <Tabs.Root value={view.view} onValueChange={(v) => (view.view = v as TraceViewMode)}>
    <Tabs.List class="h-auto rounded-md p-0.5">
      <Tabs.Trigger value="waterfall" class="rounded px-2.5 py-0.5 text-xs">Waterfall</Tabs.Trigger>
      <Tabs.Trigger value="flame" class="rounded px-2.5 py-0.5 text-xs">Flame graph</Tabs.Trigger>
      <Tabs.Trigger value="stats" class="rounded px-2.5 py-0.5 text-xs">Stats</Tabs.Trigger>
    </Tabs.List>
  </Tabs.Root>

  <div class="relative w-full md:w-[220px] md:flex-none">
    <Input
      type="search"
      data-trace-search
      aria-label="Search spans"
      placeholder="Search spans, attributes"
      class="h-7 pr-16 text-xs md:text-xs"
      value={view.query}
      oninput={(e) => view.setQuery(e.currentTarget.value)}
      onkeydown={onSearchKey}
    />
    <span class="pointer-events-none absolute inset-y-0 right-2 flex items-center gap-1.5 text-muted-foreground">
      {#if counter}
        <span data-testid="match-counter" aria-live="polite">{counter}</span>
      {:else}
        <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]">/</kbd>
      {/if}
    </span>
  </div>

  {#if treeView}
    <Button variant="outline" size="sm" class={chip} aria-pressed={view.criticalPathOn} onclick={() => (view.criticalPathOn = !view.criticalPathOn)}>
      Critical path
    </Button>
    {#if view.view === 'waterfall'}
      <Button variant="outline" size="sm" class={chip} aria-pressed={view.errorsOnly} onclick={() => (view.errorsOnly = !view.errorsOnly)}>
        Errors only
      </Button>
    {/if}
    <Button variant="outline" size="sm" class={chip} disabled={view.errorIds.length === 0} onclick={() => view.nextError()}>
      Next error
      <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground">N</kbd>
    </Button>
    <!-- The flame graph draws every span whatever the tree state, so these only exist for the waterfall. -->
    {#if view.view === 'waterfall'}
      <Button variant="outline" size="sm" class={chip} onclick={() => view.expandAll()}>Expand all</Button>
      <Button variant="outline" size="sm" class={chip} onclick={() => view.collapseAll()}>Collapse all</Button>
    {/if}
  {/if}

  <div class="ml-auto flex items-center gap-2">
    {#if view.view === 'flame'}
      <SelectField
        size="sm"
        class="h-7 w-32 text-xs"
        aria-label="Color by"
        value={view.colorBy}
        onValueChange={(v) => (view.colorBy = v as TraceColorBy)}
        options={[
          { value: 'service', label: 'Color: service' },
          { value: 'status', label: 'Color: status' },
          { value: 'kind', label: 'Color: kind' },
        ]}
      />
    {/if}
    {#if !$isMobile}
      <SelectField
        size="sm"
        class="h-7 w-36 text-xs"
        aria-label="Dock"
        value={view.dock}
        onValueChange={(v) => (view.dock = v as TraceDock)}
        options={[
          { value: 'right', label: 'Dock right' },
          { value: 'bottom', label: 'Dock bottom' },
        ]}
      />
    {/if}
    {#if treeView}
      <Button variant="outline" size="sm" class={chip} onclick={() => view.fit()}>
        Fit
        <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground">F</kbd>
      </Button>
    {/if}
  </div>
</div>
