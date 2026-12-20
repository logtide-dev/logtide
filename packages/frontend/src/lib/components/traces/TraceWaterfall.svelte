<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { computeWindow, revealScrollTop } from '$lib/components/search/virtual-window';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import { missingParentIds, type DisplayRow } from '$lib/utils/trace-analysis';
  import type { SpanRecord } from '$lib/api/traces';
  import SpanBadge from './SpanBadge.svelte';
  import { attrText, spanBadges } from './span-semantics';
  import { barGeometry } from './waterfall';
  import { formatDuration } from './format';
  import { describeSkew } from '$lib/utils/clock-skew';
  import { projectBoundaries } from './span-projects';
  import type { TraceViewState } from './trace-view-state.svelte';

  interface Props {
    state: TraceViewState;
    /** Mark roots whose parent is not in the loaded spans. Off for truncated traces. */
    showMissingParents?: boolean;
  }

  let { state: view, showMissingParents = true }: Props = $props();

  const ROW_HEIGHT = 26;
  const FALLBACK_VIEWPORT = 600;
  const DRAG_MIN_PX = 4;
  /** The `py-1` above the first row. */
  const ROWS_PAD_TOP = 4;

  let scroller = $state<HTMLElement | null>(null);
  let header = $state<HTMLElement | null>(null);
  let axis = $state<HTMLElement | null>(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let focusedIndex = $state(-1);
  let drag = $state<{ a: number; b: number } | null>(null);
  let suppressClick = false;
  let cancelDrag: (() => void) | null = null;

  const rows = $derived(view.rows);
  const win = $derived(view.window);
  const traceStart = $derived(view.traceStart);
  const windowed = $derived(computeWindow({ scrollTop, viewportHeight, rowHeight: ROW_HEIGHT, count: rows.length }));
  const visibleRows = $derived(rows.slice(windowed.start, windowed.end));

  const missing = $derived(showMissingParents ? missingParentIds(flatSpans()) : new Set<string>());
  /** Spans that start a project's part of a trace sent to several projects: they carry the project name. */
  const projectStarts = $derived(projectBoundaries(flatSpans()));
  const matchSet = $derived(new Set(view.matches));
  const hasQuery = $derived(view.query.trim().length > 0);

  function flatSpans(): SpanRecord[] {
    const out: SpanRecord[] = [];
    const seen = new Set<string>();
    const stack = [...view.roots];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (seen.has(n.span_id)) continue;
      seen.add(n.span_id);
      out.push(n);
      for (const child of n.children) stack.push(child);
    }
    return out;
  }

  const ticks = $derived(
    [0, 0.25, 0.5, 0.75, 1].map((f) => {
      const at = win.from + (win.to - win.from) * f;
      return at <= 0 ? '0ms' : formatDuration(at);
    })
  );

  /** Bars are always colored by service (Color by is a flame graph control); errors stay destructive. */
  function colorFor(span: SpanRecord): string {
    if (span.status_code === 'ERROR') return 'hsl(var(--destructive))';
    return serviceColorVar(span.service_name, view.services);
  }

  function pinnedValue(span: SpanRecord, key: string): string {
    const own = span.attributes?.[key];
    const value = own !== undefined && own !== null ? own : span.resource_attributes?.[key];
    return attrText(value);
  }

  function isCritical(row: DisplayRow): boolean {
    if (!view.criticalPathOn) return false;
    if (row.merged) return row.merged.some((m) => view.critical.ids.has(m.span_id));
    return view.critical.ids.has(row.node.span_id);
  }

  /** Critical path mode fades every bar that is not on the path. */
  function isFaded(row: DisplayRow): boolean {
    return view.criticalPathOn && !isCritical(row);
  }

  function isDim(row: DisplayRow): boolean {
    if (hasQuery) {
      const hit = matchSet.has(row.node.span_id) || (row.merged?.some((m) => matchSet.has(m.span_id)) ?? false);
      if (!hit) return true;
    }
    return view.serviceFilter !== null && row.node.service_name !== view.serviceFilter;
  }

  function eventMarks(row: DisplayRow): Array<{ pct: number; exception: boolean; name: string }> {
    if (row.merged || !Array.isArray(row.node.events)) return [];
    const span = win.to - win.from;
    if (span <= 0) return [];
    const out: Array<{ pct: number; exception: boolean; name: string }> = [];
    for (const event of row.node.events) {
      const at = typeof event?.time === 'string' ? Date.parse(event.time) : NaN;
      if (!Number.isFinite(at)) continue;
      const offset = at - traceStart;
      if (offset < win.from || offset > win.to) continue;
      const name = typeof event.name === 'string' ? event.name : 'event';
      out.push({ pct: ((offset - win.from) / span) * 100, exception: name === 'exception', name });
    }
    return out;
  }

  function selfFraction(row: DisplayRow): number {
    if (row.merged) return 0;
    const timing = view.timings.get(row.node.span_id);
    if (!timing || timing.duration <= 0) return 1;
    return Math.min(1, timing.self / timing.duration);
  }

  // ---- scrolling ----
  function measure() {
    if (!scroller) return;
    viewportHeight = Math.max(0, scroller.clientHeight - (header?.offsetHeight ?? 0));
  }

  function onScroll() {
    if (scroller) scrollTop = scroller.scrollTop;
  }

  function scrollToIndex(index: number) {
    if (!scroller) return;
    measure();
    const vh = viewportHeight > 0 ? viewportHeight : FALLBACK_VIEWPORT;
    // Rows start ROWS_PAD_TOP below the content origin: shift into row coordinates and back.
    const top = revealScrollTop(index, ROW_HEIGHT, vh, scrollTop - ROWS_PAD_TOP) + ROWS_PAD_TOP;
    if (top !== scrollTop) {
      scroller.scrollTop = top;
      scrollTop = top;
    }
  }

  async function focusIndex(index: number) {
    if (index < 0 || index >= rows.length) return;
    focusedIndex = index;
    scrollToIndex(index);
    await tick();
    scroller?.querySelector<HTMLElement>(`[data-row-index="${index}"]`)?.focus();
  }

  // Selecting from elsewhere (search, error jump) brings the row into view.
  $effect(() => {
    const id = view.selectedSpanId;
    if (!id) return;
    untrack(() => {
      const index = rows.findIndex((r) => r.node.span_id === id || (r.merged?.some((m) => m.span_id === id) ?? false));
      if (index < 0) return;
      scrollToIndex(index);
      // Keyboard focus follows a selection made by next/previous error or match, but only when it is already in the rows.
      const active = document.activeElement;
      if (active instanceof HTMLElement && scroller?.contains(active) && active.closest('[data-span-row]') && focusedIndex !== index) {
        void focusIndex(index);
      }
    });
  });

  onMount(() => {
    measure();
    const onResize = () => measure();
    window.addEventListener('resize', onResize);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && scroller) {
      observer = new ResizeObserver(onResize);
      observer.observe(scroller);
    }
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !axis) return;
      e.preventDefault();
      const rect = axis.getBoundingClientRect();
      const frac = rect.width > 0 ? Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) : 0.5;
      view.zoomBy(e.deltaY < 0 ? 0.8 : 1.25, view.window.from + frac * (view.window.to - view.window.from));
    };
    scroller?.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('resize', onResize);
      observer?.disconnect();
      scroller?.removeEventListener('wheel', onWheel);
      cancelDrag?.();
    };
  });

  // ---- pointer ----
  function onLanePointerDown(e: PointerEvent) {
    // Touch keeps native scrolling; zooming by drag is for mouse and pen.
    if (e.button !== 0 || (e.pointerType !== 'mouse' && e.pointerType !== 'pen')) return;
    cancelDrag?.();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (rect.width <= 0) return;
    const frac = (x: number) => Math.min(1, Math.max(0, (x - rect.left) / rect.width));
    const startX = e.clientX;
    drag = { a: frac(startX), b: frac(startX) };

    const move = (ev: PointerEvent) => {
      if (drag) drag = { a: drag.a, b: frac(ev.clientX) };
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      drag = null;
      cancelDrag = null;
    };
    const up = (ev: PointerEvent) => {
      const a = frac(startX);
      const b = frac(ev.clientX);
      stop();
      if (Math.abs(b - a) * rect.width < DRAG_MIN_PX) return;
      const { from, to } = view.window;
      const width = to - from;
      view.zoomTo(from + Math.min(a, b) * width, from + Math.max(a, b) * width);
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
    };
    const cancel = () => stop();
    cancelDrag = stop;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  }

  function zoomToRow(row: DisplayRow) {
    view.zoomTo(row.start - traceStart, row.end - traceStart);
  }

  // ---- selection and keyboard ----
  function activate(row: DisplayRow) {
    if (suppressClick) return;
    if (row.merged) {
      view.reveal(row.merged[0].span_id);
      return;
    }
    // Always select: a double click fires two clicks and must not toggle. Escape deselects.
    view.select(row.node.span_id);
  }

  function parentIndex(index: number): number {
    const depth = rows[index].depth;
    for (let k = index - 1; k >= 0; k--) if (rows[k].depth < depth) return k;
    return -1;
  }

  function isExpandable(row: DisplayRow): boolean {
    return row.merged === null && row.node.children.length > 0;
  }

  function onRowKeydown(e: KeyboardEvent, row: DisplayRow, index: number) {
    if (e.target !== e.currentTarget) return;
    switch (e.key) {
      case 'Enter':
      case ' ':
        e.preventDefault();
        activate(row);
        break;
      case 'Escape':
        if (view.selectedSpanId !== null) {
          e.preventDefault();
          view.select(null);
        }
        break;
      case 'ArrowDown':
        e.preventDefault();
        focusIndex(index + 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        focusIndex(index - 1);
        break;
      case 'ArrowRight':
        e.preventDefault();
        if (row.merged) view.reveal(row.merged[0].span_id);
        else if (isExpandable(row) && view.collapsed.has(row.node.span_id)) view.toggle(row.node.span_id);
        else focusIndex(index + 1);
        break;
      case 'ArrowLeft': {
        e.preventDefault();
        if (isExpandable(row) && !view.collapsed.has(row.node.span_id)) {
          view.toggle(row.node.span_id);
        } else {
          const parent = parentIndex(index);
          if (parent >= 0) focusIndex(parent);
        }
        break;
      }
    }
  }

  const tabbableIndex = $derived.by(() => {
    let index = windowed.start;
    if (focusedIndex >= 0 && focusedIndex < rows.length) {
      index = focusedIndex;
    } else {
      const sel = view.selectedSpanId;
      const at = sel ? rows.findIndex((r) => r.node.span_id === sel) : -1;
      if (at >= 0) index = at;
    }
    // Keep a rendered row tabbable so Tab always has an entry point.
    return index >= windowed.start && index < windowed.end ? index : windowed.start;
  });

  /** A bar with no room on either side carries its duration itself, or the text would cover the name. */
  const durationInside = (g: { leftPct: number; widthPct: number }) => g.leftPct < 15 && g.leftPct + g.widthPct > 85;
</script>

<!-- Phones: the timeline scrolls sideways inside this box; the name column stays put. -->
<div
  bind:this={scroller}
  data-testid="waterfall-scroll"
  class="relative max-h-[calc(100dvh-14rem)] min-h-[320px] overflow-auto {drag ? 'select-none' : ''}"
  onscroll={onScroll}
>
  <div class="text-xs max-md:min-w-[640px]">
    <div bind:this={header} class="sticky top-0 z-20 flex border-b bg-card py-1.5 pl-4 pr-4">
      <div class="w-[280px] shrink-0 pr-2 font-medium text-muted-foreground max-md:sticky max-md:left-0 max-md:z-10 max-md:w-[170px] max-md:bg-card">
        Service and operation
      </div>
      {#each view.pinned as key (key)}
        <div class="w-28 shrink-0 truncate pr-2 font-mono text-[11px] text-muted-foreground" title={key}>{key}</div>
      {/each}
      <div bind:this={axis} class="relative flex-1">
        <div class="flex justify-between text-muted-foreground">
          {#each ticks as tick, i (i)}
            <span>{tick}</span>
          {/each}
        </div>
        {#if drag}
          <div
            data-testid="zoom-selection"
            class="pointer-events-none absolute inset-y-0 bg-primary/20"
            style="left: {Math.min(drag.a, drag.b) * 100}%; width: {Math.abs(drag.b - drag.a) * 100}%"
          ></div>
        {/if}
      </div>
    </div>

    <div class="py-1">
      {#if windowed.padTop > 0}
        <div aria-hidden="true" style="height: {windowed.padTop}px"></div>
      {/if}
      {#each visibleRows as row, j (row.key)}
        {@const index = windowed.start + j}
        {@const span = row.node}
        {@const selected = view.selectedSpanId === span.span_id}
        {@const expanded = !view.collapsed.has(span.span_id)}
        {@const color = colorFor(span)}
        {@const geometry = barGeometry(row.start, row.end, win, traceStart)}
        {@const critical = isCritical(row)}
        {@const dim = isDim(row)}
        {@const faded = isFaded(row)}
        {@const duration = row.end - row.start}
        {@const label = row.merged
          ? `${span.service_name}: ${span.operation_name}, ${row.merged.length} spans, ${formatDuration(duration)}`
          : `${span.service_name}: ${span.operation_name}, ${formatDuration(span.duration_ms)}`}
        <div
          data-span-row
          data-row-index={index}
          data-critical={critical ? '' : undefined}
          data-dim={dim ? '' : undefined}
          class="flex h-[26px] cursor-pointer items-center px-4 hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring {selected
            ? 'bg-primary/10 shadow-[inset_2px_0_0_hsl(var(--primary))]'
            : ''} {dim ? 'opacity-40' : ''}"
          role="button"
          tabindex={index === tabbableIndex ? 0 : -1}
          aria-pressed={row.merged ? undefined : selected}
          aria-label={label}
          onclick={() => activate(row)}
          onfocus={() => (focusedIndex = index)}
          onkeydown={(e) => onRowKeydown(e, row, index)}
        >
          <div
            class="flex w-[280px] shrink-0 items-center gap-1.5 overflow-hidden whitespace-nowrap pr-2 max-md:sticky max-md:left-0 max-md:z-10 max-md:w-[170px] {selected
              ? 'max-md:bg-muted'
              : 'max-md:bg-card'}"
            style="padding-left: {row.depth * 14}px"
          >
            {#if isExpandable(row)}
              <button
                type="button"
                class="flex size-3 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted"
                aria-label={expanded ? 'Collapse children' : 'Expand children'}
                aria-expanded={expanded}
                onclick={(e) => {
                  e.stopPropagation();
                  view.toggle(span.span_id);
                }}
                onkeydown={(e) => e.stopPropagation()}
              >
                {#if expanded}
                  <ChevronDown class="size-3" aria-hidden="true" />
                {:else}
                  <ChevronRight class="size-3" aria-hidden="true" />
                {/if}
              </button>
            {:else}
              <span class="w-3 shrink-0"></span>
            {/if}
            <i class="size-2 shrink-0 rounded-[2px]" style="background: {serviceColorVar(span.service_name, view.services)}" aria-hidden="true"></i>
            {#if !row.merged}
              {#each spanBadges(span) as badge (badge.title)}
                <SpanBadge {badge} />
              {/each}
            {/if}
            <span class="min-w-0 truncate font-medium" title="{span.service_name}: {span.operation_name}">{span.operation_name}</span>
            {#if row.merged}
              <span class="shrink-0 rounded-lg border px-1.5 text-[10px] text-muted-foreground">x{row.merged.length.toLocaleString('en-US')}</span>
            {/if}
            {#if !row.merged && span.project_name && projectStarts.has(span.span_id)}
              <span class="max-w-32 shrink-0 truncate rounded-lg border px-1.5 text-[10px] text-muted-foreground" title="Project: {span.project_name}">{span.project_name}</span>
            {/if}
            {#if !row.merged && span.clock_skew}
              <span class="shrink-0 rounded-lg border border-warning/40 px-1.5 text-[10px] text-warning-text" title="Clock skew adjusted: moved {describeSkew(span.clock_skew.delta_ms)} to fit its parent">skew</span>
            {/if}
            {#if showMissingParents && missing.has(span.span_id) && row.depth === 0}
              <span class="shrink-0 rounded-lg border border-warning/40 px-1.5 text-[10px] text-warning-text" title="The parent span of this span is not in the trace">parent missing</span>
            {/if}
          </div>

          {#each view.pinned as key (key)}
            <div class="w-28 shrink-0 truncate pr-2 font-mono text-[11px] text-muted-foreground" title={row.merged ? '' : pinnedValue(span, key)}>
              {row.merged ? '' : pinnedValue(span, key)}
            </div>
          {/each}

          <!-- Double click zooms anywhere on the lane: the first click opens the panel and reflows the bars, but the row stays put. -->
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div
            data-span-lane
            class="relative h-full flex-1 cursor-crosshair {faded ? 'opacity-[0.45]' : ''}"
            data-faded={faded ? '' : undefined}
            onpointerdown={onLanePointerDown}
            ondblclick={() => zoomToRow(row)}
          >
            {#if geometry.visible}
              <div
                data-span-bar
                class="absolute top-[6px] h-[14px] min-w-[2px] rounded-[3px]"
                style="left: {geometry.leftPct}%; width: {geometry.widthPct}%; background: {color}; opacity: 0.45"
                title="{span.operation_name}: {formatDuration(duration)}"
              ></div>
              {#if critical}
                <div
                  data-span-crit
                  class="pointer-events-none absolute top-[6px] h-[14px] min-w-[2px] rounded-[3px] shadow-[0_0_0_1.5px_hsl(var(--foreground))]"
                  style="left: {geometry.leftPct}%; width: {geometry.widthPct}%"
                ></div>
              {/if}
              {#if !row.merged}
                <div
                  data-span-self
                  class="pointer-events-none absolute top-[6px] h-[14px] min-w-[2px] rounded-[3px]"
                  style="left: {geometry.leftPct}%; width: {geometry.widthPct * selfFraction(row)}%; background: {color}"
                ></div>
              {/if}
              {#each eventMarks(row) as mark, k (k)}
                <i
                  data-span-event
                  class="pointer-events-none absolute top-[3px] size-[7px] rotate-45 border-[1.5px] bg-card {mark.exception ? 'border-destructive' : 'border-muted-foreground'}"
                  style="left: calc({mark.pct}% - 4px)"
                  title={mark.name}
                ></i>
              {/each}
              <span
                data-span-duration
                class="pointer-events-none absolute top-[5px] whitespace-nowrap font-mono text-[10px] {durationInside(geometry) ? 'text-foreground' : 'text-muted-foreground'}"
                style={durationInside(geometry)
                  ? `right: calc(${100 - geometry.leftPct - geometry.widthPct}% + 5px)`
                  : geometry.leftPct + geometry.widthPct > 85
                  ? `right: calc(${100 - geometry.leftPct}% + 5px)`
                  : `left: calc(${geometry.leftPct + geometry.widthPct}% + 5px)`}
              >{formatDuration(duration)}</span>
            {/if}
          </div>
        </div>
      {/each}
      {#if windowed.padBottom > 0}
        <div aria-hidden="true" style="height: {windowed.padBottom}px"></div>
      {/if}
    </div>
  </div>
</div>
