<script lang="ts">
  import CapabilityGate from '$lib/components/app/CapabilityGate.svelte';
  import WebVitalsContent from './WebVitalsContent.svelte';
</script>

<CapabilityGate capability="web_vitals.enabled" feature="Web vitals">
  <WebVitalsContent />
</CapabilityGate>
