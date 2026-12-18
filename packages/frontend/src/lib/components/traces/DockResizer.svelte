<script lang="ts">
  import { clampDockWidth, DOCK_WIDTH } from './dock-width';

  interface Props {
    width: number;
    /** Width of the area the panel shares with the trace. */
    available: number;
    onResize: (width: number) => void;
    /** At the end of a drag and on every key, to remember the choice. */
    onCommit: () => void;
  }

  let { width, available, onResize, onCommit }: Props = $props();

  const STEP = 24;
  let from: { x: number; width: number } | null = $state(null);

  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    from = { x: e.clientX, width };
  }

  function move(e: PointerEvent) {
    if (from) onResize(clampDockWidth(from.width + from.x - e.clientX, available));
  }

  function up() {
    if (!from) return;
    from = null;
    onCommit();
  }

  function key(e: KeyboardEvent) {
    const delta = e.key === 'ArrowLeft' ? STEP : e.key === 'ArrowRight' ? -STEP : 0;
    if (!delta) return;
    e.preventDefault();
    onResize(clampDockWidth(width + delta, available));
    onCommit();
  }

  function reset() {
    onResize(DOCK_WIDTH.default);
    onCommit();
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  role="separator"
  tabindex="0"
  aria-orientation="vertical"
  aria-label="Resize the span panel"
  aria-valuenow={Math.round(width)}
  aria-valuemin={DOCK_WIDTH.min}
  aria-valuemax={clampDockWidth(Infinity, available)}
  title="Drag to resize, double click to reset"
  class="absolute inset-y-0 -left-1 z-20 hidden w-2 cursor-col-resize touch-none transition-colors hover:bg-primary/40 focus-visible:bg-primary/40 focus-visible:outline-none lg:block {from ? 'bg-primary/40' : ''}"
  onpointerdown={down}
  onpointermove={move}
  onpointerup={up}
  onpointercancel={up}
  onkeydown={key}
  ondblclick={reset}
></div>
