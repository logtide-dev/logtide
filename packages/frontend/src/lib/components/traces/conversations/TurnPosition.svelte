<script lang="ts">
  import { untrack } from 'svelte';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import MessagesSquare from '@lucide/svelte/icons/messages-square';
  import { tracesAPI } from '$lib/api/traces';
  import { createLatest } from '$lib/utils/latest';
  import { traceDetailUrl } from '$lib/utils/trace-links';
  import { conversationFromTraceUrl, rangeAround, turnPosition } from './conversation-links';

  interface Props {
    conversationId: string;
    traceId: string;
    startTime: string;
    projectId: string;
  }

  let { conversationId, traceId, startTime, projectId }: Props = $props();

  let position = $state.raw<ReturnType<typeof turnPosition>>(null);
  const guard = createLatest();

  $effect(() => {
    const query = { projectId, id: conversationId, ...rangeAround(startTime), limit: 0, offset: 0 };
    const trace = traceId;
    untrack(() => void load(query, trace));
  });

  // Only an extra: without it the link to the conversation is still there.
  async function load(query: Parameters<typeof tracesAPI.getConversationTurns>[0], trace: string) {
    const isCurrent = guard.begin();
    position = null;
    try {
      const data = await tracesAPI.getConversationTurns(query);
      if (isCurrent()) position = turnPosition(trace, data);
    } catch (e) {
      console.warn('Could not load the place in the conversation:', e);
    }
  }

  const step = 'inline-flex size-6 items-center justify-center rounded hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
</script>

<nav aria-label="Conversation" class="mt-2 inline-flex max-w-full items-center gap-1 rounded-md border px-1 text-xs" data-testid="turn-position">
  {#if position?.previous}
    <a class={step} href={traceDetailUrl(position.previous, projectId)} aria-label="Previous turn" title="Previous turn"><ChevronLeft class="size-3.5" aria-hidden="true" /></a>
  {/if}
  <a
    class="inline-flex min-w-0 items-center gap-1.5 rounded px-1.5 py-1 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    href={conversationFromTraceUrl(projectId, conversationId, startTime)}
    title={conversationId}
  >
    <MessagesSquare class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
    {#if position}
      <span class="tabular-nums">Turn {position.index.toLocaleString('en-US')} of {position.total.toLocaleString('en-US')}</span>
    {:else}
      <span>View conversation</span>
    {/if}
  </a>
  {#if position?.next}
    <a class={step} href={traceDetailUrl(position.next, projectId)} aria-label="Next turn" title="Next turn"><ChevronRight class="size-3.5" aria-hidden="true" /></a>
  {/if}
</nav>
