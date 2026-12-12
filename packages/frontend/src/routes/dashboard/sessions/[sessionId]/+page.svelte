<script lang="ts">
  import CapabilityGate from '$lib/components/app/CapabilityGate.svelte';
  import SessionDetail from './SessionDetail.svelte';
</script>

<CapabilityGate capability="sessions.enabled" feature="Sessions">
  <SessionDetail />
</CapabilityGate>
