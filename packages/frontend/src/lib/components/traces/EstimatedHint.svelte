<script lang="ts">
  import { estimatedText } from './estimated';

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
    <button
      type="button"
      class="inline-flex h-6 items-center rounded px-1 text-primary-text underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-9"
      aria-expanded={open}
      aria-controls={explanationId}
      onclick={() => (open = !open)}
    >
      What does estimated mean?
    </button>
  </p>
  {#if open}
    <p id={explanationId} class="mt-0.5" data-testid="estimated-explanation">
      This project keeps a share of its traces. Counts, error rates and throughput are scaled up from the spans
      that were kept, so they are estimates, marked with ~. Percentiles come from stored spans and are not scaled.
    </p>
  {/if}
</div>
