<script lang="ts">
  import Notice from '$lib/components/app/Notice.svelte';

  let { ignored }: { ignored?: boolean } = $props();
</script>

{#if ignored}
  <Notice tone="warning" title="A reverse proxy is not trusted">
    Requests of several clients arrive from one private address with X-Forwarded-For, which is ignored because
    TRUST_PROXY is false. They share one rate limit, sign-in attempts included, and can lock each other out. Behind
    one reverse proxy set TRUST_PROXY=1 and restart the backend.
  </Notice>
{/if}
