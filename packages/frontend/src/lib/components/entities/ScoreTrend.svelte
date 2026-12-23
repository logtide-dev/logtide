<!--
  Score over the last 7 days against the line that opens an incident. One
  series, so no legend; screen readers get the same numbers as a table.
-->
<script lang="ts">
  import { formatTimestamp } from '$lib/utils/datetime';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { n } from './entity-text';

  let { history, threshold }: { history: Array<{ at: string; score: number }>; threshold: number } = $props();

  const HEIGHT = 220;
  const LEFT = 40;
  const RIGHT = 12;
  const TOP = 16;
  const BOTTOM = 24;

  let box = $state<HTMLElement | null>(null);
  let width = $state(600);
  $effect(() => {
    if (!box || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => (width = box!.clientWidth || 600));
    observer.observe(box);
    return () => observer.disconnect();
  });
  const plot = $derived(Math.max(1, width - LEFT - RIGHT));
  const top = $derived(Math.ceil((Math.max(threshold, ...history.map((p) => p.score)) * 1.1) / 10) * 10);
  const x = (i: number) => LEFT + (history.length > 1 ? (i / (history.length - 1)) * plot : plot / 2);
  const y = (score: number) => TOP + (1 - score / top) * (HEIGHT - TOP - BOTTOM);
  const line = $derived(history.map((p, i) => `${x(i)},${y(p.score)}`).join(' '));
  const area = $derived(history.length ? `${x(0)},${y(0)} ${line} ${x(history.length - 1)},${y(0)}` : '');

  let active = $state<number | null>(null);
  const point = $derived(active === null ? null : history[active]);

  const when = (at: string) => {
    $displayPreferences;
    return formatTimestamp(at, { precision: 'minute' });
  };

  /** One label a day, or every other day where they would touch; none under "Now". */
  const DAY_LABEL = 64;
  const days = $derived.by(() => {
    $displayPreferences;
    if (history.length < 2) return [];
    const perDay = 86_400_000 / Math.max(1, new Date(history[1].at).getTime() - new Date(history[0].at).getTime());
    const gap = (plot / (history.length - 1)) * perDay;
    const every = Math.max(1, Math.round(perDay * Math.max(1, Math.ceil(DAY_LABEL / Math.max(1, gap)))));
    return history
      .map((p, i) => ({ i, text: formatTimestamp(p.at, { dateOnly: true }) }))
      .filter(({ i }) => i % every === 0 && LEFT + plot - x(i) >= DAY_LABEL);
  });

  function nearest(event: PointerEvent) {
    const box = (event.currentTarget as SVGElement).getBoundingClientRect();
    const ratio = (event.clientX - box.left - LEFT) / plot;
    active = Math.min(history.length - 1, Math.max(0, Math.round(ratio * (history.length - 1))));
  }

  function step(event: KeyboardEvent) {
    const last = history.length - 1;
    const from = active ?? last;
    const next = { ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    active = Math.min(last, Math.max(0, next));
  }

  const summary = $derived(
    history.length
      ? `Score over the last 7 days, from ${n(history[0].score)} to ${n(history[history.length - 1].score)}. Incident line at ${n(threshold)}. Use the arrow keys to read each point.`
      : 'No history',
  );
</script>

<figure>
  <div class="relative" bind:this={box}>
    <!-- Focusable so that the points can be read with the keyboard. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <svg
      role="img"
      aria-label={summary}
      tabindex="0"
      height={HEIGHT}
      class="w-full overflow-visible rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onpointermove={nearest}
      onpointerleave={() => (active = null)}
      onblur={() => (active = null)}
      onkeydown={step}
    >
      {#each [0, top / 2, top] as tickValue (tickValue)}
        <line x1={LEFT} x2={LEFT + plot} y1={y(tickValue)} y2={y(tickValue)} class="stroke-border" stroke-width="1" />
        <text x={LEFT - 6} y={y(tickValue) + 4} text-anchor="end" class="fill-muted-foreground text-xs">{n(Math.round(tickValue))}</text>
      {/each}
      <polygon points={area} class="fill-primary" opacity="0.1" />
      <polyline points={line} fill="none" class="stroke-primary" stroke-width="2" stroke-linejoin="round" />
      <line x1={LEFT} x2={LEFT + plot} y1={y(threshold)} y2={y(threshold)} class="stroke-muted-foreground" stroke-width="1.5" stroke-dasharray="6 4" />
      <text x={LEFT + 4} y={y(threshold) - 5} class="fill-muted-foreground text-xs">Opens an incident at {n(threshold)}</text>
      {#if history.length}
        {#each days as day (day.i)}
          <text x={x(day.i)} y={HEIGHT - 6} text-anchor={day.i === 0 ? 'start' : 'middle'} class="fill-muted-foreground text-xs">{day.text}</text>
        {/each}
        <text x={x(history.length - 1)} y={HEIGHT - 6} text-anchor="end" class="fill-muted-foreground text-xs">Now</text>
      {/if}
      {#if point && active !== null}
        <line x1={x(active)} x2={x(active)} y1={TOP} y2={y(0)} class="stroke-muted-foreground" stroke-width="1" />
        <circle cx={x(active)} cy={y(point.score)} r="5" class="fill-primary stroke-card" stroke-width="2" />
      {/if}
    </svg>
    <div
      aria-live="polite"
      class="pointer-events-none absolute top-0 -translate-x-1/2 whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md {point ? '' : 'sr-only'}"
      style={point && active !== null ? `left: ${Math.min(Math.max(x(active), 80), LEFT + plot - 70)}px` : ''}
    >
      {#if point}<span class="font-semibold">{n(point.score)}</span> {when(point.at)}{/if}
    </div>
  </div>
  <!-- `relative` keeps the hidden table inside the figure, so it adds no height to the page. -->
  <div class="relative">
    <div class="sr-only">
      <table>
        <caption>Score over the last 7 days</caption>
        <thead><tr><th scope="col">When</th><th scope="col">Score</th></tr></thead>
        <tbody>
          {#each history as p (p.at)}
            <tr><td>{when(p.at)}</td><td>{n(p.score)}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  </div>
</figure>
