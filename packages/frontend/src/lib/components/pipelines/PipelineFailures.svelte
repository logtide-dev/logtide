<script lang="ts">
  import type { PipelineFailures } from '$lib/api/log-pipeline';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';

  interface Props {
    failures?: PipelineFailures;
    /** Adds how the numbers are counted. */
    explain?: boolean;
  }
  let { failures, explain = false }: Props = $props();

  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const parts = $derived(
    failures
      ? [
          failures.error > 0 ? plural(failures.error, 'error') : '',
          failures.timeout > 0 ? plural(failures.timeout, 'timeout') : '',
          failures.overload > 0 ? `${failures.overload} skipped for lack of capacity` : '',
        ].filter(Boolean)
      : []
  );
</script>

{#if parts.length > 0}
  <div class="flex items-start gap-1.5 text-xs text-warning-text" data-testid="pipeline-failures">
    <AlertTriangle class="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    <p>
      Step failures in the last 24 hours: {parts.join(', ')}
      {#if explain}
        <span class="block text-muted-foreground">
          A log counts once for each step that failed on it. It is stored anyway, without the missing fields.
        </span>
      {/if}
    </p>
  </div>
{/if}
