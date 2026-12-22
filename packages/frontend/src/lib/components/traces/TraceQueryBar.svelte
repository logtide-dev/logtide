<script lang="ts">
  import type { Snippet } from 'svelte';
  import X from '@lucide/svelte/icons/x';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import type { FilterChip } from '$lib/utils/trace-filters';
  import QuerySyntaxHelp from '$lib/components/search/QuerySyntaxHelp.svelte';
  import { validateAttr, removeAttrChip } from './attr';
  import { ATTR_EXAMPLES, ATTR_NOTE, SPAN_ATTR_EXAMPLES } from './attr-help';

  interface Props {
    /** The committed attr string (from the URL). */
    attr: string;
    /** Facet and range chips; attribute clauses are derived from `attr`. */
    chips: FilterChip[];
    onAttr: (attr: string) => void;
    onClearChip: (chip: FilterChip) => void;
    onClearAll: () => void;
    onJumpToTrace: (traceId: string) => void;
    /** The trace id box; the Analyze tab leaves it out to keep its controls on one row. */
    showTraceJump?: boolean;
    /** Page controls that share the row, as on the logs page. */
    actions?: Snippet;
  }

  let { attr, chips, onAttr, onClearChip, onClearAll, onJumpToTrace, showTraceJump = true, actions }: Props = $props();

  let draft = $state('');
  let traceIdDraft = $state('');

  // Follow the committed value (URL changes, chip removal, clear all).
  $effect(() => {
    draft = attr;
  });

  // Without the trace id box this is the Analyze tab, where a clause applies to spans.
  const surface = $derived(showTraceJump ? 'trace' : 'span');
  const validation = $derived(validateAttr(draft, surface));
  const committed = $derived(validateAttr(attr, surface));
  const attrChips = $derived(committed.ok ? committed.chips : []);
  const hasChips = $derived(chips.length > 0 || attrChips.length > 0);

  function commit() {
    if (!validation.ok) return;
    const next = draft.trim();
    if (next === attr.trim()) return;
    onAttr(next);
  }

  // The Enter that confirms Japanese or Chinese composition is not ours (229 is Safari).
  const composing = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229;

  function onQueryKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !composing(e)) {
      e.preventDefault();
      commit();
    }
  }

  function jump() {
    const id = traceIdDraft.trim();
    if (!id) return;
    onJumpToTrace(id);
  }

  function onTraceKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !composing(e)) {
      e.preventDefault();
      jump();
    }
  }

  const chipClass =
    'inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs text-secondary-foreground';
  const removeClass =
    'rounded-full p-0.5 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
</script>

<div class="space-y-2">
  <div class="flex flex-wrap items-start gap-2">
    <div class="relative min-w-0 flex-1 md:min-w-[16rem]">
      <Input
        id="trace-query-input"
        type="text"
        class="h-9 pr-8 font-mono text-xs max-md:h-11"
        placeholder="attr filters, e.g. http.route:/api/checkout -retry:true"
        aria-label="Attribute filter"
        aria-invalid={!validation.ok}
        aria-describedby={validation.ok ? undefined : 'trace-query-error'}
        bind:value={draft}
        onkeydown={onQueryKeydown}
      />
      {#if draft === ''}
        <kbd
          class="pointer-events-none absolute inset-y-0 right-2 my-auto hidden h-5 items-center rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground md:flex"
        >/</kbd>
      {/if}
      {#if !validation.ok}
        <p id="trace-query-error" class="mt-1 text-xs text-destructive-text" role="alert">
          {validation.error} (character {validation.position + 1})
        </p>
      {/if}
    </div>

    <QuerySyntaxHelp
      class="max-md:size-11"
      rows={showTraceJump ? ATTR_EXAMPLES : SPAN_ATTR_EXAMPLES}
      intro={showTraceJump ? 'A trace matches when one of its spans satisfies every clause.' : 'A span matches when it satisfies every clause.'}
      note={ATTR_NOTE}
    />

    {#if showTraceJump}
    <div class="flex items-center gap-2 max-md:w-full">
      <Input
        id="trace-id-input"
        type="text"
        class="h-9 font-mono text-xs max-md:h-11 max-md:flex-1 md:w-40"
        placeholder="Trace id"
        aria-label="Trace id"
        bind:value={traceIdDraft}
        onkeydown={onTraceKeydown}
      />
      <Button variant="outline" size="sm" class="h-9 max-md:h-11" onclick={jump}>Go</Button>
    </div>
    {/if}
    {@render actions?.()}
  </div>

  {#if hasChips}
    <div class="flex flex-wrap items-center gap-2">
      {#each chips as chip (chip.id)}
        <span class={chipClass}>
          {chip.label}
          <button
            type="button"
            class={removeClass}
            aria-label="Remove {chip.label}"
            onclick={() => onClearChip(chip)}
          >
            <X class="size-3" aria-hidden="true" />
          </button>
        </span>
      {/each}
      {#each attrChips as chip (chip.start)}
        <span class="{chipClass} font-mono">
          {chip.text}
          <button
            type="button"
            class={removeClass}
            aria-label="Remove attribute filter {chip.text}"
            onclick={() => onAttr(removeAttrChip(attr, chip))}
          >
            <X class="size-3" aria-hidden="true" />
          </button>
        </span>
      {/each}
      <Button variant="ghost" size="sm" onclick={onClearAll}>Clear all</Button>
    </div>
  {/if}
</div>
