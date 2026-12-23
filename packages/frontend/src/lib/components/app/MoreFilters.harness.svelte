<script lang="ts">
  // Test harness: one main filter and one rare one.
  import MoreFilters from './MoreFilters.svelte';
  let { mainCount = 0, count = 0 }: { mainCount?: number; count?: number } = $props();
</script>

<MoreFilters {mainCount} {count}>
  {#snippet main()}<button type="button">Severity</button>{/snippet}
  <button type="button">Source</button>
</MoreFilters>
