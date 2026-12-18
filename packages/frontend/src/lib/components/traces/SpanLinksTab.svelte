<script lang="ts">
  import KeyValueTable from '$lib/components/app/KeyValueTable.svelte';
  import CopyButton from '$lib/components/app/CopyButton.svelte';
  import { traceDetailUrl } from '$lib/utils/trace-links';

  interface Props {
    /** `span.links` as stored: records with trace_id, span_id and attributes. */
    links: Array<Record<string, unknown>> | null;
    currentTraceId: string;
    projectId: string;
    /** Same-trace link clicked. */
    onSelectSpan: (spanId: string) => void;
    /** False for a same-trace span the page did not load (truncated trace). */
    isKnown?: (spanId: string) => boolean;
  }

  let { links, currentTraceId, projectId, onSelectSpan, isKnown = () => true }: Props = $props();

  interface LinkRow {
    traceId: string;
    spanId: string;
    attributes: Record<string, unknown>;
  }

  function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }

  // Stored links use snake_case; accept camelCase too.
  const rows = $derived.by<LinkRow[]>(() => {
    const out: LinkRow[] = [];
    for (const raw of Array.isArray(links) ? links : []) {
      if (!raw || typeof raw !== 'object') continue;
      const traceId = text(raw.trace_id) || text(raw.traceId);
      const spanId = text(raw.span_id) || text(raw.spanId);
      if (!traceId || !spanId) continue;
      const attrs = raw.attributes;
      out.push({
        traceId,
        spanId,
        attributes: attrs && typeof attrs === 'object' && !Array.isArray(attrs) ? (attrs as Record<string, unknown>) : {},
      });
    }
    return out;
  });
</script>

{#if rows.length === 0}
  <p class="px-3.5 py-2 text-sm text-muted-foreground">No links recorded</p>
{:else}
  <ul class="space-y-2 px-3.5 py-2">
    {#each rows as link, i (i)}
      {@const sameTrace = link.traceId === currentTraceId}
      <li class="rounded-md border border-border p-2.5" aria-label="Link {i + 1}">
        <dl class="grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-1 text-xs">
          <dt class="text-muted-foreground">Trace id</dt>
          <dd class="flex items-center gap-1 break-all font-mono">
            <span>{link.traceId}</span>
            <CopyButton value={link.traceId} ariaLabel="Copy trace id" />
          </dd>
          <dt class="text-muted-foreground">Span id</dt>
          <dd class="break-all font-mono">{link.spanId}</dd>
        </dl>
        <div class="mt-2">
          {#if sameTrace}
            {#if isKnown(link.spanId)}
              <button
                type="button"
                class="text-xs font-medium text-primary-text underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Go to span {link.spanId}"
                onclick={() => onSelectSpan(link.spanId)}
              >
                Go to span in this trace
              </button>
            {:else}
              <span class="text-xs text-muted-foreground">Span not loaded</span>
            {/if}
          {:else}
            <a
              class="text-xs font-medium text-primary-text underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Open trace {link.traceId}"
              href={traceDetailUrl(link.traceId, projectId, link.spanId)}
            >
              Open linked trace
            </a>
          {/if}
        </div>
        {#if Object.keys(link.attributes).length > 0}
          <div class="mt-2">
            <KeyValueTable data={link.attributes} showCopy={false} />
          </div>
        {/if}
      </li>
    {/each}
  </ul>
{/if}
