<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { isMobile } from '$lib/stores/media-query';
  import Plus from '@lucide/svelte/icons/plus';
  import Minus from '@lucide/svelte/icons/minus';
  import { computeWindow, revealScrollTop } from '$lib/components/search/virtual-window';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import type { CompareRow, CompareSide } from '$lib/utils/trace-compare';
  import { formatDuration } from '../format';
  import { barGeometry, filterCompareRows, formatDelta } from './compare-model';

  interface Props {
    rows: CompareRow[];
    changedOnly?: boolean;
    errorsOnly?: boolean;
    /** Services of both traces in a stable order, for the bar colors. */
    serviceOrder?: string[];
    /** Length of the shared time scale, the longer of the two traces. */
    scaleMs: number;
    onOpen: (side: 'a' | 'b', spanId: string) => void;
  }

  let { rows, changedOnly = false, errorsOnly = false, serviceOrder = [], scaleMs, onOpen }: Props = $props();

  const MAX_INDENT_LEVELS = 12;
  const ROW_HEIGHT = 28;
  const PHONE_ROW_HEIGHT = 62;
  // Desktop rows are one line; a phone gets two (name, then the numbers and the two bars).
  const rowHeight = $derived($isMobile ? PHONE_ROW_HEIGHT : ROW_HEIGHT);

  let scroller = $state<HTMLElement | null>(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);

  const visible = $derived(filterCompareRows(rows, { changedOnly, errorsOnly }));
  const windowed = $derived(computeWindow({ scrollTop, viewportHeight, rowHeight, count: visible.length }));
  const shown = $derived(visible.slice(windowed.start, windowed.end));

  function measure() {
    if (scroller) viewportHeight = scroller.clientHeight;
  }

  onMount(() => {
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && scroller) {
      observer = new ResizeObserver(measure);
      observer.observe(scroller);
    }
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  });

  function colorFor(row: CompareRow, side: CompareSide): string {
    if (side.error) return 'hsl(var(--destructive))';
    return serviceColorVar(row.service, serviceOrder);
  }

  function labelFor(row: CompareRow, which: 'a' | 'b', side: CompareSide): string {
    const what = row.group
      ? `${row.group[which === 'a' ? 'countA' : 'countB']} spans`
      : formatDuration(side.durationMs);
    return `Open ${row.service}: ${row.operation} in trace ${which.toUpperCase()}, ${what}`;
  }

  function deltaTone(row: CompareRow): string {
    const d = row.durationDeltaMs;
    if (d === null || !row.changed) return 'text-muted-foreground';
    return d > 0 ? 'text-warning-text' : 'text-success-text';
  }

  /** Move to the same bar of the next row that has one, keeping it in view. */
  async function moveFocus(from: number, step: 1 | -1, which: 'a' | 'b') {
    let index = from + step;
    while (index >= 0 && index < visible.length && !visible[index][which]) index += step;
    if (index < 0 || index >= visible.length || !scroller) return;
    measure();
    const top = revealScrollTop(index, rowHeight, viewportHeight > 0 ? viewportHeight : 600, scrollTop);
    if (top !== scrollTop) {
      scroller.scrollTop = top;
      scrollTop = top;
    }
    await tick();
    scroller.querySelector<HTMLElement>(`[data-row-index="${index}"] [data-side="${which}"]`)?.focus();
  }

  function onBarKeydown(e: KeyboardEvent, index: number, which: 'a' | 'b') {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      void moveFocus(index, 1, which);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      void moveFocus(index, -1, which);
    }
  }
</script>

<div class="overflow-hidden rounded-lg border bg-card" data-testid="compare-tree">
  <div class="flex h-9 items-center gap-2 border-b bg-muted px-3 text-xs font-medium text-muted-foreground">
    <div class="min-w-0 flex-1">Operation</div>
    <div class="w-16 shrink-0 text-right max-md:hidden">A</div>
    <div class="w-16 shrink-0 text-right max-md:hidden">B</div>
    <div class="w-[4.5rem] shrink-0 text-right max-md:hidden">Delta</div>
    <div class="flex w-[34%] shrink-0 gap-2 max-md:hidden" aria-hidden="true">
      <div class="flex-1">A</div>
      <div class="flex-1">B</div>
    </div>
  </div>

  {#if visible.length === 0}
    <p class="px-3 py-8 text-center text-sm text-muted-foreground" role="status">No rows match these filters.</p>
  {:else}
    <div
      bind:this={scroller}
      data-testid="compare-scroll"
      class="max-h-[calc(100dvh-18rem)] min-h-[240px] overflow-x-hidden overflow-y-auto"
      onscroll={() => scroller && (scrollTop = scroller.scrollTop)}
    >
      {#if windowed.padTop > 0}
        <div aria-hidden="true" style="height: {windowed.padTop}px"></div>
      {/if}
      {#each shown as row, j (row.key)}
        {@const index = windowed.start + j}
        <div
          data-compare-row
          data-row-index={index}
          data-presence={row.presence}
          data-changed={row.changed ? '' : undefined}
          style="height: {rowHeight}px"
          class="flex items-center gap-2 border-b border-border/40 px-3 text-xs hover:bg-accent/40 max-md:flex-wrap max-md:content-center max-md:gap-x-3 max-md:gap-y-0.5"
        >
          <div class="flex min-w-0 flex-1 items-center gap-1.5 max-md:basis-full" style="padding-left: {Math.min(row.depth, MAX_INDENT_LEVELS) * 12}px">
            {#if row.presence === 'b'}
              <span class="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-success-text" title="Only in trace B">
                <Plus class="size-3" aria-hidden="true" />Added
              </span>
            {:else if row.presence === 'a'}
              <span class="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-medium text-destructive-text" title="Only in trace A">
                <Minus class="size-3" aria-hidden="true" />Removed
              </span>
            {/if}
            <span
              class="size-2 shrink-0 rounded-full"
              style="background: {serviceColorVar(row.service, serviceOrder)}"
              aria-hidden="true"
            ></span>
            <span class="min-w-0 flex-1 truncate" title="{row.service}: {row.operation}">{row.operation}</span>
            {#if row.group}
              <span class="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                {row.group.countA === row.group.countB
                  ? `${row.group.countA.toLocaleString('en-US')} spans`
                  : `${row.group.countA.toLocaleString('en-US')} to ${row.group.countB.toLocaleString('en-US')} spans`}
              </span>
            {/if}
            {#if row.statusChanged}
              <span class="shrink-0 text-[10px] font-medium text-destructive-text">Status changed</span>
            {/if}
          </div>
          <div class="w-16 shrink-0 text-right font-mono tabular-nums max-md:w-auto max-md:text-left" data-testid="duration-a">
            {#if row.a}<span class="mr-1 text-muted-foreground md:hidden">A</span>{formatDuration(row.a.durationMs)}{/if}
          </div>
          <div class="w-16 shrink-0 text-right font-mono tabular-nums max-md:w-auto max-md:text-left" data-testid="duration-b">
            {#if row.b}<span class="mr-1 text-muted-foreground md:hidden">B</span>{formatDuration(row.b.durationMs)}{/if}
          </div>
          <div class="w-[4.5rem] shrink-0 text-right font-mono tabular-nums max-md:w-auto max-md:ml-auto {deltaTone(row)}" data-testid="delta">
            {row.durationDeltaMs === null ? '' : formatDelta(row.durationDeltaMs)}
          </div>
          <div
            data-testid="lanes"
            class="flex w-[34%] shrink-0 gap-2 max-md:w-full max-md:flex-col max-md:gap-0.5"
          >
            {#each [['a', row.a], ['b', row.b]] as const as [which, side] (which)}
              <div class="relative h-3 flex-1 rounded-sm bg-muted/50 max-md:h-2 max-md:flex-none">
                {#if side}
                  {@const g = barGeometry(side, scaleMs)}
                  <button
                    type="button"
                    data-side={which}
                    class="absolute inset-y-0 min-w-[3px] rounded-[2px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                    style="left: {g.left}%; width: {g.width}%; background: {colorFor(row, side)}"
                    aria-label={labelFor(row, which, side)}
                    title={labelFor(row, which, side)}
                    onclick={() => onOpen(which, side.spanId)}
                    onkeydown={(e) => onBarKeydown(e, index, which)}
                  ></button>
                {/if}
              </div>
            {/each}
          </div>
        </div>
      {/each}
      {#if windowed.padBottom > 0}
        <div aria-hidden="true" style="height: {windowed.padBottom}px"></div>
      {/if}
    </div>
  {/if}
</div>
