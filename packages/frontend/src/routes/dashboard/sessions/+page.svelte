<script lang="ts">
  import CapabilityGate from '$lib/components/app/CapabilityGate.svelte';
  import SessionsList from './SessionsList.svelte';
</script>

<CapabilityGate capability="sessions.enabled" feature="Sessions">
  <SessionsList />
</CapabilityGate>
