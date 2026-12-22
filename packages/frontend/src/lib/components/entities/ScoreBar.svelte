<!-- How close a score is to the line that opens an incident: full at the line. The words beside it say the same. -->
<script lang="ts">
  let { score, threshold, class: className = '' }: { score: number; threshold: number; class?: string } = $props();

  const share = $derived(threshold > 0 ? Math.min(1, Math.max(0, score / threshold)) : 0);
</script>

<div data-testid="score-bar" class="h-1.5 w-full overflow-hidden rounded-full bg-muted {className}" aria-hidden="true">
  <div class="h-full rounded-full {share >= 1 ? 'bg-destructive' : share >= 0.5 ? 'bg-warning' : 'bg-primary'}" style="width: {Math.round(share * 100)}%"></div>
</div>
