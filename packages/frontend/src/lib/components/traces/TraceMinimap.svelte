<script lang="ts">
  import { onDestroy } from 'svelte';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import type { SpanRecord } from '$lib/api/traces';
  import type { TraceViewState } from './trace-view-state.svelte';

  interface Props {
    state: TraceViewState;
  }

  let { state: view }: Props = $props();

  const MAX_LINES = 2000;
  const LANES = 11;
  const MIN_WINDOW_FRACTION = 0.005;

  let track = $state<HTMLElement | null>(null);
  let drag: {
    mode: 'move' | 'left' | 'right';
    pointerId: number;
    startX: number;
    from: number;
    to: number;
    trackWidth: number;
    target: HTMLElement;
  } | null = null;

  const duration = $derived(Math.max(view.traceDuration, 0));
  const win = $derived(view.window);
  const leftPct = $derived(duration > 0 ? (win.from / duration) * 100 : 0);
  const widthPct = $derived(duration > 0 ? ((win.to - win.from) / duration) * 100 : 100);

  type Line = { id: string; left: number; width: number; lane: number; color: string };

  const lines = $derived.by<Line[]>(() => {
    if (duration <= 0) return [];
    const timings = view.timings;
    const all: SpanRecord[] = [];
    const seen = new Set<string>();
    // Pre-order with an explicit stack: a trace thousands of levels deep must not overflow the call stack.
    const stack: (typeof view.roots)[number][] = [];
    for (let i = view.roots.length - 1; i >= 0; i--) stack.push(view.roots[i]);
    while (stack.length > 0) {
      const n = stack.pop()!;
      if (seen.has(n.span_id)) continue;
      seen.add(n.span_id);
      all.push(n);
      for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
    }
    const startOf = (s: SpanRecord) => timings.get(s.span_id)?.start ?? 0;
    all.sort((a, b) => startOf(a) - startOf(b));

    let picked = all;
    if (all.length > MAX_LINES) {
      const errors = all.filter((s) => s.status_code === 'ERROR').slice(0, MAX_LINES);
      const rest = all.filter((s) => s.status_code !== 'ERROR');
      const budget = MAX_LINES - errors.length;
      const keep = new Set<string>(errors.map((s) => s.span_id));
      if (budget > 0) {
        const step = rest.length / budget;
        for (let i = 0; i < budget; i++) keep.add(rest[Math.floor(i * step)].span_id);
      }
      picked = all.filter((s) => keep.has(s.span_id));
    }

    return picked.map((s, i) => {
      const t = timings.get(s.span_id);
      const start = (t?.start ?? 0) - view.traceStart;
      const len = t?.duration ?? 0;
      return {
        id: s.span_id,
        left: Math.min(Math.max((start / duration) * 100, 0), 100),
        width: Math.max((len / duration) * 100, 0.2),
        lane: i % LANES,
        color: s.status_code === 'ERROR' ? 'hsl(var(--destructive))' : serviceColorVar(s.service_name, view.services),
      };
    });
  });

  function begin(event: PointerEvent, mode: 'move' | 'left' | 'right') {
    if (duration <= 0 || !track) return;
    event.stopPropagation();
    event.preventDefault();
    const target = event.currentTarget as HTMLElement;
    drag = {
      mode,
      pointerId: event.pointerId,
      startX: event.clientX,
      from: win.from,
      to: win.to,
      trackWidth: track.getBoundingClientRect().width,
      target,
    };
    target.setPointerCapture?.(event.pointerId);
  }

  function move(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId || drag.trackWidth <= 0) return;
    const delta = ((event.clientX - drag.startX) / drag.trackWidth) * duration;
    const minWidth = duration * MIN_WINDOW_FRACTION;
    if (drag.mode === 'move') {
      view.zoomTo(drag.from + delta, drag.to + delta);
    } else if (drag.mode === 'left') {
      const from = Math.min(Math.max(drag.from + delta, 0), drag.to - minWidth);
      view.zoomTo(from, drag.to);
    } else {
      const to = Math.max(Math.min(drag.to + delta, duration), drag.from + minWidth);
      view.zoomTo(drag.from, to);
    }
  }

  function end(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.target.releasePointerCapture?.(drag.pointerId);
    drag = null;
  }

  function onKey(event: KeyboardEvent) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = (win.to - win.from) * 0.1;
    view.pan(event.key === 'ArrowLeft' ? -step : step);
  }

  onDestroy(() => {
    if (drag) drag.target.releasePointerCapture?.(drag.pointerId);
    drag = null;
  });
</script>

<div
  bind:this={track}
  data-minimap
  class="relative mx-4 h-[34px] overflow-hidden rounded bg-muted/50"
>
  {#each lines as line (line.id)}
    <i
      data-minimap-line
      class="pointer-events-none absolute h-0.5 rounded-[1px]"
      style="left:{line.left}%;width:{line.width}%;top:{2 + line.lane * 3}px;background:{line.color}"
    ></i>
  {/each}
  <div
    data-minimap-window
    role="slider"
    tabindex="0"
    aria-label="Visible time window"
    aria-valuemin={0}
    aria-valuemax={Math.round(duration)}
    aria-valuenow={Math.round(win.from)}
    class="absolute inset-y-0 cursor-grab touch-none rounded-[3px] border border-primary bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
    style="left:{leftPct}%;width:{widthPct}%"
    onpointerdown={(e) => begin(e, 'move')}
    onpointermove={move}
    onpointerup={end}
    onpointercancel={end}
    onkeydown={onKey}
  >
    <div
      role="presentation"
      data-minimap-handle="left"
      class="absolute inset-y-0 -left-0.5 w-1.5 cursor-ew-resize touch-none bg-primary/60"
      onpointerdown={(e) => begin(e, 'left')}
      onpointermove={move}
      onpointerup={end}
      onpointercancel={end}
    ></div>
    <div
      role="presentation"
      data-minimap-handle="right"
      class="absolute inset-y-0 -right-0.5 w-1.5 cursor-ew-resize touch-none bg-primary/60"
      onpointerdown={(e) => begin(e, 'right')}
      onpointermove={move}
      onpointerup={end}
      onpointercancel={end}
    ></div>
  </div>
</div>
