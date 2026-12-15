<script lang="ts">
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import Clock from '@lucide/svelte/icons/clock';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    message: string;
    /** The query hit the time limit: the heading changes, the message already says how to narrow it. */
    timedOut?: boolean;
    onRetry?: () => void;
  }

  let { message, timedOut = false, onRetry }: Props = $props();
</script>

<div
  role="alert"
  class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center"
>
  {#if timedOut}
    <Clock class="size-5 text-muted-foreground" aria-hidden="true" />
  {:else}
    <TriangleAlert class="size-5 text-destructive-text" aria-hidden="true" />
  {/if}
  <p class="text-sm font-medium">{timedOut ? 'The query timed out' : 'Could not load the analysis'}</p>
  <p class="max-w-md text-xs text-muted-foreground">{message}</p>
  {#if onRetry}
    <Button variant="outline" size="sm" onclick={onRetry}>Retry</Button>
  {/if}
</div>
