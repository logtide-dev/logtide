<script lang="ts">
  import { getCapabilityUsage, type CapabilityUsage } from '$lib/api/usage';
  import Gauge from '@lucide/svelte/icons/gauge';
  import Notice from '$lib/components/app/Notice.svelte';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    organizationId: string;
    role: 'owner' | 'admin' | 'member' | null | undefined;
    manageHref?: string;
  }

  let { organizationId, role, manageHref = '/dashboard/settings/usage' }: Props = $props();

  const NEAR_LIMIT = 0.8;

  let caps = $state<CapabilityUsage[]>([]);

  const canSee = $derived(role === 'owner' || role === 'admin');

  $effect(() => {
    const orgId = organizationId;
    if (!canSee || !orgId) {
      caps = [];
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await getCapabilityUsage(orgId);
        if (!cancelled) caps = res?.capabilities ?? [];
      } catch {
        // The banner is advisory: a failure just hides it.
        if (!cancelled) caps = [];
      }
    })();
    return () => {
      cancelled = true;
    };
  });

  const near = $derived(
    caps
      .filter((c) => c.kind === 'quota' && c.limit != null && c.limit > 0 && c.current / c.limit >= NEAR_LIMIT)
      .map((c) => ({ ...c, percent: Math.floor((c.current / (c.limit as number)) * 100) }))
      .sort((a, b) => b.percent - a.percent),
  );
</script>

{#if canSee && near.length > 0}
  <Notice tone="warning" icon={Gauge} data-testid="quota-near-limit-banner">
    <ul class="space-y-0.5">
      {#each near as cap (cap.capability)}
        <li>{cap.description} is at {cap.percent.toLocaleString('en-US')}% of your plan limit.</li>
      {/each}
    </ul>
    {#snippet actions()}<Button size="sm" variant="outline" class="h-8 max-md:h-11" href={manageHref}>View usage</Button>{/snippet}
  </Notice>
{/if}
