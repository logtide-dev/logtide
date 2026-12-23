<script lang="ts">
  import type { HealthStats } from '$lib/api/admin';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    grpc: HealthStats['otlpGrpc'];
  }

  let { grpc }: Props = $props();
</script>

{#if grpc?.status === 'failed'}
  <Notice tone="danger" title="OTLP over gRPC is not running">
    {grpc.error}. Logs, traces and metrics sent over HTTP are not affected. Change the setting and restart the
    backend.
  </Notice>
{/if}
