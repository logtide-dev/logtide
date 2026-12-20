<script lang="ts">
  import { onMount } from 'svelte';
  import { computeWindow } from '$lib/components/search/virtual-window';
  import { serviceColorToken, type SpanNode } from '$lib/utils/trace-tree';
  import { formatDuration } from './format';
  import { flameBlocks } from './flame-layout';
  import type { TraceViewState } from './trace-view-state.svelte';

  interface Props {
    state: TraceViewState;
  }

  let { state: view }: Props = $props();

  /** 20px block plus the 2px gap of the mockup. */
  const ROW_HEIGHT = 22;
  const FALLBACK_WIDTH = 1000;
  const DRAG_MIN_PX = 4;
  const KINDS = ['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER'];
  const KIND_TOKENS = ['--info', '--primary', '--critical', '--success', '--warning'];

  let scroller = $state<HTMLElement | null>(null);
  let lane = $state<HTMLElement | null>(null);
  let width = $state(0);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let drag = $state<{ a: number; b: number } | null>(null);
  let suppressClick = false;
  /** Block of the last single click: the target of a double click, wherever its second click lands. */
  let lastActivated: string | null = null;
  let cancelDrag: (() => void) | null = null;

  const win = $derived(view.window);
  const matchSet = $derived(new Set(view.matches));
  const hasQuery = $derived(view.query.trim().length > 0);

  /** Every node once, and the deepest level. */
  const index = $derived.by(() => {
    const nodes = new Map<string, SpanNode>();
    let maxDepth = -1;
    const stack = [...view.roots];
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (nodes.has(n.span_id)) continue;
      nodes.set(n.span_id, n);
      if (n.depth > maxDepth) maxDepth = n.depth;
      for (const child of n.children) stack.push(child);
    }
    return { nodes, levels: maxDepth + 1 };
  });

  const windowed = $derived(computeWindow({ scrollTop, viewportHeight, rowHeight: ROW_HEIGHT, count: index.levels, overscan: 2 }));
  const blocks = $derived(
    flameBlocks(view.roots, win, view.traceStart, width > 0 ? width : FALLBACK_WIDTH, { start: windowed.start, end: windowed.end }, view.timings)
  );
  const rows = $derived.by(() => {
    const out: Array<{ depth: number; blocks: typeof blocks }> = [];
    for (const b of blocks) {
      const last = out[out.length - 1];
      if (last && last.depth === b.depth) last.blocks.push(b);
      else out.push({ depth: b.depth, blocks: [b] });
    }
    return out;
  });
  const tabbableId = $derived.by(() => {
    const sel = view.selectedSpanId;
    if (sel && blocks.some((b) => b.id === sel)) return sel;
    return blocks[0]?.id ?? null;
  });

  /** Token name behind a span's block color; errors are always destructive. */
  function tokenFor(span: SpanNode): string {
    if (span.status_code === 'ERROR') return '--destructive';
    if (view.colorBy === 'status') return span.status_code === 'OK' ? '--success' : '--muted-foreground';
    if (view.colorBy === 'kind') {
      const at = span.kind ? KINDS.indexOf(span.kind) : -1;
      return at >= 0 ? KIND_TOKENS[at] : '--muted-foreground';
    }
    return serviceColorToken(span.service_name, view.services);
  }

  function blockStyle(span: SpanNode, b: { leftPct: number; widthPct: number }, selected: boolean, faded: boolean, dim: boolean): string {
    const token = tokenFor(span);
    const fg = token === '--muted-foreground' ? '--background' : `${token}-foreground`;
    let style = `left: ${b.leftPct}%; width: calc(${b.widthPct}% - 1px); background: hsl(var(${token})); color: hsl(var(${fg}));`;
    if (dim || faded) style += ` opacity: ${dim ? 0.4 : 0.7};`;
    if (selected) style += ' outline: 2px solid hsl(var(--foreground));';
    return style;
  }

  function isDim(span: SpanNode): boolean {
    if (hasQuery && !matchSet.has(span.span_id)) return true;
    return view.serviceFilter !== null && span.service_name !== view.serviceFilter;
  }

  function measure() {
    if (lane) width = lane.clientWidth;
    if (scroller) viewportHeight = scroller.clientHeight;
  }

  onMount(() => {
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      if (lane) observer.observe(lane);
      if (scroller) observer.observe(scroller);
    }
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey || !lane) return;
      e.preventDefault();
      const rect = lane.getBoundingClientRect();
      const frac = rect.width > 0 ? Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) : 0.5;
      view.zoomBy(e.deltaY < 0 ? 0.8 : 1.25, view.window.from + frac * (view.window.to - view.window.from));
    };
    scroller?.addEventListener('wheel', onWheel, { passive: false });
    return () => {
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
      window.removeEventListener('pointercancel', stop);
      drag = null;
      cancelDrag = null;
    };
    const up = (ev: PointerEvent) => {
      const a = frac(startX);
      const b = frac(ev.clientX);
      stop();
      if (Math.abs(b - a) * rect.width < DRAG_MIN_PX) return;
      const { from, to } = view.window;
      const span = to - from;
      view.zoomTo(from + Math.min(a, b) * span, from + Math.max(a, b) * span);
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
    };
    cancelDrag = stop;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', stop);
  }

  // ---- selection and keyboard ----
  function activate(id: string) {
    if (suppressClick) return;
    // Always select: a double click fires two clicks and must not toggle. Escape deselects.
    view.select(id);
  }

  // The first click of a double click selects and can open the span panel, which reflows the
  // lane: the second click and the dblclick may land on another block or on empty lane. So the
  // second click selects nothing and a dblclick anywhere on the lane zooms to the block the
  // first click activated (or, with no such click, to the block under the pointer).
  function onBlockClick(e: MouseEvent, id: string) {
    if (e.detail >= 2) return;
    activate(id);
    lastActivated = id;
  }

  // The remembered click is only good while its block is still selected and on the same trace.
  $effect(() => {
    if (view.selectedSpanId === null) lastActivated = null;
  });
  $effect(() => {
    void view;
    void view.traceStart;
    lastActivated = null;
  });

  function onLaneDblClick(e: MouseEvent) {
    const under = (e.target as Element | null)?.closest<HTMLElement>('[data-flame-block]')?.dataset.spanId ?? null;
    const id = lastActivated ?? under;
    if (id !== null && view.timings.has(id)) zoomToSpan(id);
  }

  function zoomToSpan(id: string) {
    view.select(id);
    const timing = view.timings.get(id);
    if (timing) view.zoomTo(timing.start - view.traceStart, timing.end - view.traceStart);
  }

  function onKeydown(e: KeyboardEvent, id: string) {
    switch (e.key) {
      case 'Enter':
      case ' ':
        e.preventDefault();
        activate(id);
        break;
      case 'Escape':
        if (view.selectedSpanId !== null) {
          e.preventDefault();
          view.select(null);
        }
        break;
      case 'ArrowRight':
      case 'ArrowLeft': {
        e.preventDefault();
        const all = Array.from(scroller?.querySelectorAll<HTMLElement>('[data-flame-block]') ?? []);
        const at = all.indexOf(e.currentTarget as HTMLElement);
        all[at + (e.key === 'ArrowRight' ? 1 : -1)]?.focus();
        break;
      }
    }
  }

  function labelFor(span: SpanNode): string {
    const skew = span.clock_skew ? ', clock skew adjusted' : '';
    return `${span.service_name}: ${span.operation_name}, ${formatDuration(span.duration_ms)}${skew}`;
  }
</script>

<div
  bind:this={scroller}
  data-testid="flame-scroll"
  class="relative max-h-[calc(100dvh-14rem)] min-h-[120px] overflow-auto px-4 pb-3.5 pt-2.5 {drag ? 'select-none' : ''}"
  onscroll={() => scroller && (scrollTop = scroller.scrollTop)}
>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div bind:this={lane} class="relative cursor-crosshair" style="height: {index.levels * ROW_HEIGHT}px" onpointerdown={onLanePointerDown} ondblclick={onLaneDblClick}>
    {#each rows as row (row.depth)}
      <div class="absolute inset-x-0 h-[22px]" style="top: {row.depth * ROW_HEIGHT}px" data-flame-row={row.depth}>
        {#each row.blocks as b (b.id)}
          {@const span = index.nodes.get(b.id)}
          {#if span}
            {@const selected = view.selectedSpanId === b.id}
            {@const critical = !view.criticalPathOn || view.critical.ids.has(b.id)}
            {@const dim = isDim(span)}
            <button
              type="button"
              data-flame-block
              data-span-id={b.id}
              data-dim={dim ? '' : undefined}
              data-critical={view.criticalPathOn && critical ? '' : undefined}
              class="absolute top-0 h-5 cursor-pointer overflow-hidden whitespace-nowrap rounded-[3px] px-[5px] text-left text-[10px] leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              style={blockStyle(span, b, selected, !critical, dim)}
              tabindex={b.id === tabbableId ? 0 : -1}
              aria-pressed={selected}
              aria-label={labelFor(span)}
              title={labelFor(span)}
              onclick={(e) => onBlockClick(e, b.id)}
              onkeydown={(e) => onKeydown(e, b.id)}
            >{#if b.label}{span.operation_name} · {formatDuration(span.duration_ms)}{/if}</button>
          {/if}
        {/each}
      </div>
    {/each}
    {#if drag}
      <div
        data-testid="zoom-selection"
        class="pointer-events-none absolute inset-y-0 bg-primary/20"
        style="left: {Math.min(drag.a, drag.b) * 100}%; width: {Math.abs(drag.b - drag.a) * 100}%"
      ></div>
    {/if}
  </div>
</div>
