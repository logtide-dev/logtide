<script lang="ts">
  import type { HealthStats } from '$lib/api/admin';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { overallHealth } from './overview-health';
  import Notice from '$lib/components/app/Notice.svelte';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    health: HealthStats | null;
    loading: boolean;
    error?: string | null;
  }

  let { health, loading, error = null }: Props = $props();

  const info = $derived(overallHealth(health));
  const TONE = { ok: 'success', warning: 'warning', down: 'danger', pending: 'info' } as const;
</script>

{#if loading && !health}
  <Skeleton class="h-12 w-full" />
{:else}
  <Notice role="status" tone={TONE[info.tone]} title={info.label} data-testid="overview-health">
    {#if info.problems.length > 0}
      {info.problems.join(', ')}
    {:else if !health && error}
      {error}
    {/if}
    {#snippet actions()}<Button size="sm" variant="outline" class="h-8 max-md:h-11" href="/dashboard/admin/system-health">System health</Button>{/snippet}
  </Notice>
{/if}
