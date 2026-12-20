<script lang="ts">
  import { page } from './reactive-page.svelte';
  import ResetOnNavigate from '../ResetOnNavigate.svelte';

  let { broken }: { broken: { paths: string[] } } = $props();

  function content(pathname: string): string {
    if (broken.paths.includes(pathname)) throw new Error(`broken ${pathname}`);
    return `content of ${pathname}`;
  }
</script>

<svelte:boundary>
  <p>{content(page.url.pathname)}</p>
  {#snippet failed(_error, reset)}
    <ResetOnNavigate {reset} />
    <p>failed</p>
  {/snippet}
</svelte:boundary>
