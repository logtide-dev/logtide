<script lang="ts">
  // Goes inside the `failed` snippet of a boundary that lives in a layout: the
  // layout stays mounted across navigations, so without this the error of one
  // page would cover every page opened after it.
  import { untrack } from 'svelte';
  import { page } from '$app/state';

  let { reset }: { reset: () => void } = $props();

  const failedPath = page.url.pathname;

  $effect(() => {
    if (page.url.pathname !== failedPath) untrack(reset);
  });
</script>
