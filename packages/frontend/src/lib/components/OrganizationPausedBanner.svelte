<script lang="ts">
  import { untrack } from 'svelte';
  import { capabilitiesStore } from '$lib/stores/capabilities';
  import PauseCircle from '@lucide/svelte/icons/circle-pause';

  interface Props {
    organizationId: string;
  }

  let { organizationId }: Props = $props();

  const caps = $derived($capabilitiesStore);

  $effect(() => {
    const id = organizationId;
    untrack(() => void capabilitiesStore.load(id));
  });

  // Only once the capabilities of THIS organization are known, so it never flashes.
  const paused = $derived(
    caps.orgId === organizationId &&
      caps.settled &&
      !capabilitiesStore.isEnabled('organization.active', organizationId)
  );
</script>

{#if paused}
  <div
    role="status"
    data-testid="organization-paused-banner"
    class="flex flex-wrap items-center gap-3 border-b border-warning/30 bg-warning/10 px-4 py-2 text-sm"
  >
    <PauseCircle class="h-4 w-4 shrink-0 text-warning-text" />
    <span>This organization is paused: data ingestion and uptime checks are stopped.</span>
  </div>
{/if}
