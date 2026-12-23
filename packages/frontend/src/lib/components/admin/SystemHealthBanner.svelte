<script lang="ts">
  import Notice, { type NoticeTone } from '$lib/components/app/Notice.svelte';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { healthState } from './system-health';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    /** Overall status from the health stats, or null when unavailable. */
    overall: string | null;
    loading: boolean;
    error?: string | null;
  }

  let { overall, loading, error = null }: Props = $props();

  const info = $derived(healthState(overall));
  const TONE: Record<string, NoticeTone> = { ok: 'success', warning: 'warning', down: 'danger' };

  const SUMMARY: Record<string, string> = {
    healthy: 'All components are responding normally.',
    degraded: 'At least one component is slow or partially failing.',
    down: 'At least one component is not responding.',
  };
</script>

{#if loading && !overall}
  <Skeleton class="h-16 w-full" />
{:else if !overall}
  <Notice text="Overall status is unavailable{error ? `: ${error}` : ''}." />
{:else}
  <Notice role="status" tone={TONE[info.state] ?? 'info'} title="System {info.label.toLowerCase()}" text={SUMMARY[overall]} data-testid="health-banner" />
{/if}
