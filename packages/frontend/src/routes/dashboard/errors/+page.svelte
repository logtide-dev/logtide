<script lang="ts">
  import CapabilityGate from '$lib/components/app/CapabilityGate.svelte';
  import ErrorsList from './ErrorsList.svelte';
</script>

<CapabilityGate capability="errors.enabled" feature="Error tracking">
  <ErrorsList />
</CapabilityGate>
