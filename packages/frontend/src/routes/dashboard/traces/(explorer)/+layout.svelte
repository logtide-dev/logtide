<script lang="ts">
  import type { Snippet } from 'svelte';
  import TracesExplorer from '$lib/components/traces/TracesExplorer.svelte';

  let { children }: { children: Snippet } = $props();
</script>

<!-- The explorer reads its view from the path. It lives in the layout so loaded data survives a change of view. -->
<TracesExplorer />
{@render children()}
