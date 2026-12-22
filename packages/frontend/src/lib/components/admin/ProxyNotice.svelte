<script lang="ts">
  import { Alert, AlertDescription, AlertTitle } from '$lib/components/ui/alert';
  import { TriangleAlert } from '@lucide/svelte';

  let { ignored }: { ignored?: boolean } = $props();
</script>

{#if ignored}
  <Alert>
    <TriangleAlert class="size-4" />
    <AlertTitle>A reverse proxy is not trusted</AlertTitle>
    <AlertDescription>
      Requests of several clients arrive from one private address with X-Forwarded-For, which is ignored because
      TRUST_PROXY is false. They share one rate limit, sign-in attempts included, and can lock each other out. Behind
      one reverse proxy set TRUST_PROXY=1 and restart the backend.
    </AlertDescription>
  </Alert>
{/if}
