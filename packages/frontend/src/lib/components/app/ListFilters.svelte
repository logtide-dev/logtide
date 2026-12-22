<!-- The filter bar above a list: the search first, taking the free width, then the filters, all of one height. -->
<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    children: Snippet;
    'data-testid'?: string;
  }

  let { children, 'data-testid': testId }: Props = $props();
</script>

<div data-testid={testId} class="flex flex-wrap items-center gap-2">
  {@render children()}
</div>
