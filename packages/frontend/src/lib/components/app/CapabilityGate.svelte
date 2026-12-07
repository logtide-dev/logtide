<script lang="ts">
  import type { Snippet } from 'svelte';
  import { untrack } from 'svelte';
  import { currentOrganization } from '$lib/stores/organization';
  import { capabilitiesStore } from '$lib/stores/capabilities';
  import FeatureLocked from '$lib/components/FeatureLocked.svelte';

  interface Props {
    /** Switch key, e.g. "errors.enabled". */
    capability: string;
    /** Display name of the feature for the locked panel. */
    feature: string;
    children: Snippet;
  }

  let { capability, feature, children }: Props = $props();

  const org = $derived($currentOrganization);
  const caps = $derived($capabilitiesStore);
  const canManage = $derived(org?.role === 'owner' || org?.role === 'admin');

  $effect(() => {
    const id = org?.id;
    if (id) untrack(() => void capabilitiesStore.load(id));
  });

  // Content is mounted only once the capabilities of THIS organization are
  // known, so a locked area never fires its data requests.
  const ready = $derived(!!org && caps.orgId === org.id && caps.settled);
  const locked = $derived(
    ready && !!org && !capabilitiesStore.isEnabled(capability, org.id)
  );
</script>

{#if !ready}
  <div class="flex items-center justify-center py-24" role="status" aria-label="Loading">
    <div class="h-6 w-6 animate-spin rounded-full border-2 border-muted border-t-primary"></div>
  </div>
{:else if locked}
  <FeatureLocked {feature} {canManage} />
{:else}
  {@render children()}
{/if}
