<!-- Which days a daily chart counts. Shows nothing for charts that are not daily. -->
<script lang="ts">
  let { zone, class: className = '' }: { zone?: string | null; class?: string } = $props();
</script>

{#if zone}
  <p class="text-xs text-muted-foreground {className}" data-testid="day-zone">Days in {zone}</p>
{/if}
