<script lang="ts">
  import CapabilityGate from '$lib/components/app/CapabilityGate.svelte';
  import ErrorGroupDetail from './ErrorGroupDetail.svelte';
</script>

<CapabilityGate capability="errors.enabled" feature="Error tracking">
  <ErrorGroupDetail />
</CapabilityGate>
