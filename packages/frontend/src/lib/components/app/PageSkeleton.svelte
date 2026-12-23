<script lang="ts">
  interface Props {
    /** What is being loaded, for screen readers. */
    label: string;
    rows?: number;
    /** Height of each block. Make the whole at least as tall as the screen, so nothing under it jumps. */
    rowClass?: string;
  }

  let { label, rows = 5, rowClass = 'h-28' }: Props = $props();
</script>

<div class="min-h-[70vh] space-y-3" aria-busy="true" data-testid="page-skeleton">
  <span class="sr-only">{label}</span>
  {#each Array(rows) as _, i (i)}
    <div class="animate-pulse rounded-lg border bg-muted/40 {rowClass}" aria-hidden="true"></div>
  {/each}
</div>
