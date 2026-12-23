<script lang="ts">
  import { estimatedText } from './estimated';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    /** Stored spans behind the numbers, when known. */
    stored?: number | null;
  }

  let { stored = null }: Props = $props();

  let open = $state(false);
  const uid = $props.id();
  const explanationId = `estimated-explanation-${uid}`;
</script>

<!-- Below the content, never inside a column: the marks and this line shift nothing. -->
<div class="min-w-0 px-1 text-xs text-muted-foreground" data-testid="estimated-hint">
  <p class="flex flex-wrap items-center gap-x-2">
    <span>{estimatedText(stored)}</span>
    <Button size="sm" variant="ghost" class="h-6 px-2 text-xs max-md:h-9" aria-expanded={open} aria-controls={explanationId} onclick={() => (open = !open)}>
      What does estimated mean?
    </Button>
  </p>
  {#if open}
    <p id={explanationId} class="mt-0.5" data-testid="estimated-explanation">
      This project keeps a share of its traces. Counts, error rates and throughput are scaled up from the spans
      that were kept, so they are estimates, marked with ~. Percentiles come from stored spans and are not scaled.
    </p>
  {/if}
</div>
