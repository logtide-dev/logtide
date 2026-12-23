<script lang="ts">
  import { untrack, onDestroy } from 'svelte';
  import { capabilitiesStore } from '$lib/stores/capabilities';
  import PauseCircle from '@lucide/svelte/icons/circle-pause';
  import Notice from '$lib/components/app/Notice.svelte';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    organizationId: string;
  }

  let { organizationId }: Props = $props();

  // Re-check delays (ms) while the banner is shown. The extension that resumes
  // an organization on sign-in runs detached, so the first fetch can be stale.
  const RECHECK_DELAYS = [2000, 5000, 15000];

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

  let timers: ReturnType<typeof setTimeout>[] = [];

  function clearTimers() {
    timers.forEach(clearTimeout);
    timers = [];
  }

  function checkAgain() {
    void capabilitiesStore.refresh(organizationId);
  }

  // Poll only while the banner is shown; stops on hide, org change and unmount.
  $effect(() => {
    if (!paused) return;
    const id = organizationId;
    timers = RECHECK_DELAYS.map((d) => setTimeout(() => void capabilitiesStore.refresh(id), d));
    const onVisible = () => {
      if (document.visibilityState === 'visible') void capabilitiesStore.refresh(id);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimers();
      document.removeEventListener('visibilitychange', onVisible);
    };
  });

  onDestroy(clearTimers);
</script>

{#if paused}
  <Notice
    bar
    tone="warning"
    icon={PauseCircle}
    text="This organization is paused: data ingestion and uptime checks are stopped."
    data-testid="organization-paused-banner"
  >
    {#snippet actions()}<Button size="sm" variant="outline" class="h-8 max-md:h-11" onclick={checkAgain}>Check again</Button>{/snippet}
  </Notice>
{/if}
