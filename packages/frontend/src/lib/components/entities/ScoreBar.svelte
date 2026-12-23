<!--
  A score against the line that opens an incident: full at the line. Given `max`, the highest score
  around it, the bar is scaled to that and the line is a mark on it. The words beside it say the same.
-->
<script lang="ts">
  let { score, threshold, max, class: className = '' }: { score: number; threshold: number; max?: number; class?: string } = $props();

  const share = $derived(threshold > 0 ? Math.min(1, Math.max(0, score / threshold)) : 0);
  const full = $derived(Math.max(threshold, max ?? 0));
  const width = $derived(full > 0 ? Math.min(100, Math.max(0, Math.round((score / full) * 100))) : 0);
</script>

<div class="relative {className}" data-testid="score-bar" aria-hidden="true">
  <div class="h-1.5 w-full overflow-hidden rounded-full bg-muted">
    <div data-fill class="h-full rounded-full {share >= 1 ? 'bg-destructive' : share >= 0.5 ? 'bg-warning' : 'bg-primary'}" style="width: {width}%"></div>
  </div>
  {#if threshold > 0 && full > threshold}
    <div data-mark class="absolute -top-0.5 h-2.5 w-0.5 -translate-x-1/2 bg-foreground" style="left: {Math.round((threshold / full) * 100)}%"></div>
  {/if}
</div>
