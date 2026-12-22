<script lang="ts">
  import type { SourceStatus } from '$lib/api/sigma-sources';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import Spinner from '$lib/components/Spinner.svelte';

  interface Props {
    source: SourceStatus;
    paused?: boolean;
  }

  let { source, paused = false }: Props = $props();

  const n = (value: number) => value.toLocaleString('en-US');
</script>

<div class="space-y-1 text-sm">
  <p class="text-muted-foreground">
    <span class="tabular-nums">{n(source.rules.total)}</span> rules,
    <span class="tabular-nums">{n(source.rules.running)}</span> running{#if source.rules.removed > 0},
      <span class="tabular-nums">{n(source.rules.removed)}</span> no longer in the source{/if}.
    {source.updateMode === 'review' ? 'Changes wait for your review.' : 'Updates every night.'}
  </p>
  <p class="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
    {#if source.syncing}
      <span role="status" class="inline-flex items-center gap-2 text-foreground"><Spinner size="sm" /> Syncing now</span>
    {:else if paused}
      <span class="text-foreground">Paused: nothing is synced, the rules stay as they are.</span>
    {/if}
    <span>
      {#if source.lastSuccessAt}
        Last synced <Timestamp value={source.lastSuccessAt} relative />
      {:else}
        Never synced
      {/if}
    </span>
    {#if source.nextCheckAt && !source.syncing && !paused}
      <span>Next check <Timestamp value={source.nextCheckAt} precision="minute" /></span>
    {/if}
  </p>
  {#if source.problem}
    <p role="alert" class="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2">
      The last sync failed: {source.problem.message}
      {#if source.failingSince}
        <span class="text-muted-foreground">Failing since <Timestamp value={source.failingSince} relative />. The rules stay as they are.</span>
      {/if}
    </p>
  {/if}
</div>
