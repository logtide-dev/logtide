<script lang="ts">
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import { formatDuration } from './format';
  import type { TraceViewState } from './trace-view-state.svelte';

  interface Props {
    state: TraceViewState;
  }

  let { state: view }: Props = $props();

  function toggle(service: string) {
    view.serviceFilter = view.serviceFilter === service ? null : service;
  }

  const dimmed = (service: string) => view.serviceFilter !== null && view.serviceFilter !== service;
</script>

{#if view.shares.length > 0}
  <div class="mt-3" data-testid="service-strip">
    <!-- The legend below repeats each segment as a focusable button, so the segments stay out of the tab order. -->
    <div class="flex h-2.5 gap-px overflow-hidden rounded-[3px]">
      {#each view.shares as share (share.service)}
        <button
          type="button"
          data-testid="strip-segment"
          tabindex="-1"
          class="block h-full min-w-px border-0 p-0 transition-opacity {dimmed(share.service) ? 'opacity-30' : ''}"
          style="width: {share.percent}%; background: {serviceColorVar(share.service, view.services)}"
          title="{share.service}: {formatDuration(share.selfMs)} ({share.percent.toFixed(1)}%)"
          aria-label="Filter by {share.service}"
          aria-pressed={view.serviceFilter === share.service}
          onclick={() => toggle(share.service)}
        ></button>
      {/each}
    </div>
    <div class="mt-1.5 flex flex-wrap gap-x-3.5 gap-y-1 text-[11px] text-muted-foreground">
      {#each view.shares as share (share.service)}
        <button
          type="button"
          class="inline-flex items-center rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring {dimmed(share.service) ? 'opacity-50' : ''} {view.serviceFilter === share.service ? 'font-semibold text-foreground' : ''}"
          aria-pressed={view.serviceFilter === share.service}
          onclick={() => toggle(share.service)}
        >
          <i class="mr-[5px] inline-block size-2 rounded-[2px]" style="background: {serviceColorVar(share.service, view.services)}" aria-hidden="true"></i>
          {share.service}
          <span class="ml-1 font-mono tabular-nums">{formatDuration(share.selfMs)}</span>
          <span class="ml-1 font-mono tabular-nums">{share.percent.toFixed(1)}%</span>
        </button>
      {/each}
    </div>
  </div>
{/if}
