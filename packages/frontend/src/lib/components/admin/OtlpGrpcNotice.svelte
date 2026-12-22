<script lang="ts">
  import { Alert, AlertDescription, AlertTitle } from '$lib/components/ui/alert';
  import { TriangleAlert } from '@lucide/svelte';
  import type { HealthStats } from '$lib/api/admin';

  interface Props {
    grpc: HealthStats['otlpGrpc'];
  }

  let { grpc }: Props = $props();
</script>

{#if grpc?.status === 'failed'}
  <Alert variant="destructive">
    <TriangleAlert class="size-4" />
    <AlertTitle>OTLP over gRPC is not running</AlertTitle>
    <AlertDescription>
      {grpc.error}. Logs, traces and metrics sent over HTTP are not affected. Change the setting and restart the
      backend.
    </AlertDescription>
  </Alert>
{/if}
