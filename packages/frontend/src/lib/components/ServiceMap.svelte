<script lang="ts">
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import Maximize from '@lucide/svelte/icons/maximize';
  import type {
    EnrichedServiceDependencies,
    EnrichedServiceDependencyEdge,
    EnrichedServiceDependencyNode,
  } from '$lib/api/traces';
  import Button from '$lib/components/ui/button/button.svelte';
  import { serviceIcon } from '$lib/components/traces/system-icons';
  import { levelTone, stateTone } from '$lib/utils/severity';
  import { formatCount, markEstimated } from '$lib/components/traces/estimated';
  import { formatDuration } from '$lib/components/traces/format';
  import { MAP_NODE_HEIGHT, MAP_NODE_WIDTH, layoutServiceMap } from '$lib/components/traces/service-map-layout';

  interface Props {
    dependencies: EnrichedServiceDependencies;
    selected?: string | null;
    onNodeClick?: (nodeName: string) => void;
  }

  let { dependencies, selected = null, onNodeClick }: Props = $props();

  const MIN_SCALE = 0.4;
  const MAX_SCALE = 1.6;
  /** Below this the card text is hard to read: the map scrolls instead. */
  const MIN_FIT_SCALE = 0.7;
  /** With more edges than this the counts show only on the highlighted ones. */
  const MAX_LABELLED_EDGES = 12;
  const NAME_CHARS = 22;

  let svg = $state<SVGSVGElement | undefined>();
  let viewportWidth = $state(0);
  let zoom = $state<number | null>(null);
  let hovered = $state<string | null>(null);

  const uid = $props.id();
  const layout = $derived(layoutServiceMap(dependencies.nodes.map((n) => n.name), dependencies.edges));
  const fitScale = $derived(
    viewportWidth > 0 ? Math.min(1, Math.max(MIN_FIT_SCALE, viewportWidth / layout.width)) : 1,
  );
  const scale = $derived(zoom ?? fitScale);
  const busiest = $derived(Math.max(1, ...dependencies.edges.map((e) => e.callCount)));
  const focus = $derived(hovered ?? selected);
  const nearFocus = $derived.by(() => {
    if (focus === null) return null;
    const near = new Set([focus]);
    for (const e of dependencies.edges) {
      if (e.source === focus) near.add(e.target);
      if (e.target === focus) near.add(e.source);
    }
    return near;
  });

  function zoomBy(factor: number) {
    zoom = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale * factor));
  }

  function toneOf(errorRate: number) {
    if (errorRate >= 0.1) return stateTone('failed');
    if (errorRate >= 0.01) return levelTone('warn');
    return stateTone('ok');
  }

  const errorText = (n: EnrichedServiceDependencyNode) =>
    markEstimated(`${(n.errorRate * 100).toFixed(1)}%`, n.estimated, n.errorRate);

  function shortCount(value: number, estimated?: boolean): string {
    if (value < 1000) return formatCount(value, estimated);
    const text = value.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 });
    return markEstimated(text, estimated, value);
  }

  const shortName = (name: string, chars = NAME_CHARS) => (name.length > chars ? `${name.slice(0, chars - 1)}\u2026` : name);

  function nodeLabel(n: EnrichedServiceDependencyNode): string {
    const parts = [
      n.name,
      `Calls: ${formatCount(n.totalCalls, n.estimated)}`,
      `Error rate: ${errorText(n)}`,
      `Avg latency: ${formatDuration(n.avgLatencyMs)}`,
    ];
    if (n.p95LatencyMs != null) parts.push(`p95 latency: ${formatDuration(n.p95LatencyMs)}`);
    if (n.estimated) parts.push('estimated');
    return parts.join('\n');
  }

  function edgeLabel(e: EnrichedServiceDependencyEdge): string {
    const notes = [e.type === 'log_correlation' ? 'log correlation' : '', e.estimated ? 'estimated' : ''].filter(Boolean);
    return [`${e.source} to ${e.target}`, `Calls: ${formatCount(e.callCount, e.estimated)}`, ...notes].join('\n');
  }

  const edgeWidth = (calls: number) => 1 + 1.75 * (Math.log1p(calls) / Math.log1p(busiest));
  const touchesFocus = (e: EnrichedServiceDependencyEdge) => e.source === focus || e.target === focus;

  function onKeydown(event: KeyboardEvent, name: string) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onNodeClick?.(name);
  }

  const STYLE_PROPS = [
    'fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'opacity',
    'font-family', 'font-size', 'font-weight', 'text-anchor',
  ];

  /** PNG data URL of the whole map at twice its size, or null when the browser cannot draw it. */
  export async function exportPng(): Promise<string | null> {
    if (!svg) return null;
    const { width, height } = layout;
    const copy = svg.cloneNode(true) as SVGSVGElement;
    const originals = svg.querySelectorAll<SVGElement>('*');
    // Classes mean nothing outside the page: write the resolved colors and fonts on the copy.
    copy.querySelectorAll<SVGElement>('*').forEach((el, i) => {
      const computed = getComputedStyle(originals[i]);
      for (const prop of STYLE_PROPS) el.style.setProperty(prop, computed.getPropertyValue(prop));
    });
    copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    copy.setAttribute('width', String(width * 2));
    copy.setAttribute('height', String(height * 2));

    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
    try {
      await image.decode();
    } catch {
      return null;
    }
    const canvas = document.createElement('canvas');
    canvas.width = width * 2;
    canvas.height = height * 2;
    const context = canvas.getContext('2d');
    if (!context) return null;
    const card = svg.querySelector('[data-map-card]');
    context.fillStyle = card ? getComputedStyle(card).fill : 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
    return canvas.toDataURL('image/png');
  }
</script>

<div class="relative">
  <div class="absolute right-2 top-2 z-10 flex rounded-md border bg-card">
    <Button variant="ghost" size="icon" class="size-8" aria-label="Zoom out" title="Zoom out" onclick={() => zoomBy(1 / 1.2)}>
      <Minus class="size-4" aria-hidden="true" />
    </Button>
    <Button variant="ghost" size="icon" class="size-8" aria-label="Zoom in" title="Zoom in" onclick={() => zoomBy(1.2)}>
      <Plus class="size-4" aria-hidden="true" />
    </Button>
    <Button variant="ghost" size="icon" class="size-8" aria-label="Fit to width" title="Fit to width" onclick={() => (zoom = null)}>
      <Maximize class="size-4" aria-hidden="true" />
    </Button>
  </div>

  <div class="flex max-h-[70vh] min-h-[320px] overflow-auto pt-12" bind:clientWidth={viewportWidth}>
    <svg
      bind:this={svg}
      class="m-auto block shrink-0"
      width={layout.width * scale}
      height={layout.height * scale}
      viewBox="0 0 {layout.width} {layout.height}"
      role="group"
      aria-label="Services and the calls between them"
    >
      <defs>
        {#each [{ id: 'base', fill: 'fill-muted-foreground' }, { id: 'focus', fill: 'fill-primary' }] as marker (marker.id)}
          <marker id="{uid}-{marker.id}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto">
            <path d="M0,0.5 L8,4 L0,7.5 z" class={marker.fill} />
          </marker>
        {/each}
      </defs>

      {#each layout.edges as { edge, path } (`${edge.source}\n${edge.target}\n${edge.type}`)}
        {@const lit = focus !== null && touchesFocus(edge)}
        <g data-map-edge opacity={focus === null ? 0.55 : lit ? 1 : 0.12}>
          <title>{edgeLabel(edge)}</title>
          <path
            d={path}
            fill="none"
            class={lit ? 'stroke-primary' : 'stroke-muted-foreground'}
            stroke-width={edgeWidth(edge.callCount)}
            stroke-dasharray={edge.type === 'log_correlation' ? '5 4' : undefined}
            marker-end="url(#{uid}-{lit ? 'focus' : 'base'})"
          />
        </g>
      {/each}

      {#each dependencies.nodes as node (node.name)}
        {@const at = layout.nodes.get(node.name)}
        {@const tone = toneOf(node.errorRate)}
        {@const icon = serviceIcon(node.name)}
        {#if at}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <g
            data-map-node={node.name}
            transform="translate({at.x},{at.y})"
            class="group cursor-pointer outline-none transition-opacity"
            opacity={nearFocus && !nearFocus.has(node.name) ? 0.35 : 1}
            role="button"
            tabindex="0"
            aria-label={nodeLabel(node).split('\n').join(', ')}
            aria-pressed={selected === node.name}
            onclick={() => onNodeClick?.(node.name)}
            onkeydown={(event) => onKeydown(event, node.name)}
            onmouseenter={() => (hovered = node.name)}
            onmouseleave={() => (hovered = null)}
            onfocus={() => (hovered = node.name)}
            onblur={() => (hovered = null)}
          >
            <title>{nodeLabel(node)}</title>
            <rect
              data-map-card
              width={MAP_NODE_WIDTH}
              height={MAP_NODE_HEIGHT}
              rx="8"
              class="fill-card {selected === node.name || hovered === node.name ? 'stroke-primary' : 'stroke-muted-foreground/40'}"
              stroke-width={selected === node.name ? 2 : 1}
            />
            <circle cx="16" cy="21" r="4" fill={tone.chart} />
            <text x="28" y="25.5" class="fill-foreground text-[13px] font-medium">{shortName(node.name, icon ? NAME_CHARS - 3 : NAME_CHARS)}</text>
            {#if icon}
              <svg x={MAP_NODE_WIDTH - 26} y="13" width="16" height="16" viewBox="0 0 24 24" class="fill-muted-foreground" data-testid="node-mark" aria-hidden="true"><path d={icon.path} /></svg>
            {/if}
            <text x="12" y="46" class="fill-muted-foreground text-[11px] tabular-nums">{shortCount(node.totalCalls, node.estimated)} calls</text>
            <text
              x="115"
              y="46"
              text-anchor="end"
              class="text-[11px] tabular-nums {node.errorRate >= 0.01 ? `fill-current font-medium ${tone.text}` : 'fill-muted-foreground'}"
            >{errorText(node)}</text>
            <text x={MAP_NODE_WIDTH - 12} y="46" text-anchor="end" class="fill-muted-foreground text-[11px] tabular-nums">
              {node.p95LatencyMs != null ? `p95 ${formatDuration(node.p95LatencyMs)}` : `avg ${formatDuration(node.avgLatencyMs)}`}
            </text>
          </g>
        {/if}
      {/each}

      <!-- Counts stay on top of the lines and of the cards. -->
      {#each layout.edges as { edge, labelX, labelY } (`${edge.source}\n${edge.target}\n${edge.type}`)}
        {#if focus !== null ? touchesFocus(edge) : layout.edges.length <= MAX_LABELLED_EDGES}
          {@const text = shortCount(edge.callCount, edge.estimated)}
          {@const width = text.length * 6.5 + 10}
          <g data-map-count class="pointer-events-none">
            <rect x={labelX - width / 2} y={labelY - 9} {width} height="18" rx="4" class="fill-card stroke-border" />
            <text x={labelX} y={labelY + 4} text-anchor="middle" class="fill-foreground text-[11px] tabular-nums">{text}</text>
          </g>
        {/if}
      {/each}
    </svg>
  </div>
</div>
