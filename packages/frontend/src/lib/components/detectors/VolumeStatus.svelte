<!-- What a log volume detector is doing, service by service. -->
<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import ListKeys from '$lib/components/app/ListKeys.svelte';
  import type { Snippet } from 'svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { detectorsAPI, type Detector, type VolumeStatus } from '$lib/api/detectors';
  import { checkProblem, isChecking } from './check-health';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import Hourglass from '@lucide/svelte/icons/hourglass';
  import { ANOMALY_LABELS } from './detector-text';

  interface Props {
    organizationId: string;
    detector: Pick<Detector, 'id' | 'state' | 'updatedAt'>;
    /** When it was last judged, for the page to show too. */
    lastPassAt?: string | null;
  }

  let { organizationId, detector, lastPassAt = $bindable(null) }: Props = $props();
  const detectorId = $derived(detector.id);
  /** Taken when the status is read: what it says is true of that moment. */
  let readAt = $state(0);

  const PAGE_SIZE = 50;
  let status = $state<VolumeStatus | null>(null);
  let error = $state('');
  let search = $state('');
  let pageNumber = $state(1);

  async function load() {
    error = '';
    try {
      status = await detectorsAPI.volumeStatus(organizationId, detectorId);
      readAt = Date.now();
      lastPassAt = status.lastPassAt;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not load the services';
    }
  }
  $effect(() => {
    detectorId;
    load();
  });

  const checking = $derived(isChecking(detector.state));
  const problem = $derived(status && checking ? checkProblem(status, detector.updatedAt, readAt) : null);

  const filtered = $derived.by(() => {
    const q = search.trim().toLowerCase();
    const order = { anomalous: 0, project_removed: 1, starting: 2, learning: 2, watching: 3 };
    return (status?.services ?? [])
      .filter((s) => !q || `${s.service} ${s.projectName ?? ''}`.toLowerCase().includes(q))
      .sort((a, b) => order[a.status] - order[b.status] || a.service.localeCompare(b.service));
  });
  const asSnippet = (s: unknown) => s as Snippet;

  let list = $state<HTMLElement | null>(null);
</script>

{#snippet title()}<h2 class="font-medium">Watched services</h2>{/snippet}

<ListPanel label="Watched services" heading={asSnippet(title)}>
  <div class="space-y-3">
  {#if error}
    <p role="alert" class="text-sm text-destructive-text">{error} <Button variant="link" onclick={load}>Retry</Button></p>
  {:else if !status}
    <div class="space-y-2" aria-busy="true">
      <span role="status" class="sr-only">Loading...</span>
      {#each [1, 2, 3] as row (row)}<Skeleton class="w-full" height="3rem" />{/each}
    </div>
  {:else}
    {#if problem}
      <p role="alert" class="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
        <TriangleAlert class="mt-0.5 size-4 shrink-0 text-warning-text" aria-hidden="true" />
        <span>{problem.text} Since <Timestamp value={problem.since} precision="minute" />.</span>
      </p>
    {/if}
    {#if checking}
      <p class="text-sm text-muted-foreground">
        {#if status.lastPassAt}
          Last checked <Timestamp value={status.lastPassAt} relative />.
        {:else}
          Not checked yet. The first check comes within a few minutes.
        {/if}
      </p>
    {/if}
    {#if status.hold}
      <p role="status" class="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">
        Alerts are held back since <Timestamp value={status.hold.since} precision="minute" />:
        {status.hold.reason === 'ingestion'
          ? 'LogTide itself seems to have stopped receiving logs, so the silence of your services cannot be judged.'
          : `many services went silent together (${status.hold.services.join(', ')}), which points to one cause.`}
      </p>
    {/if}
    {#if status.unreadableSince}
      <p role="alert" class="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
        Log counts could not be read since <Timestamp value={status.unreadableSince} precision="minute" />. Nothing is judged meanwhile.
      </p>
    {/if}
    {#if status.retention.shorterThanHistory}
      <p class="text-sm text-muted-foreground">
        Logs are kept {status.retention.days} days. Only the counts per 15 minutes are kept longer, to know what is usual.
      </p>
    {/if}
    {#if status.services.length > PAGE_SIZE}
      <div class="relative md:w-64"><Input {@attach shortcutKey(PAGE_KEYS.search, 'Search watched services')} aria-label="Search watched services" placeholder="Search services" bind:value={search} oninput={() => (pageNumber = 1)} /></div>
    {/if}
    <ListKeys {list} />
    <ul bind:this={list} class="divide-y divide-border rounded-md border">
      {#each filtered.slice((pageNumber - 1) * PAGE_SIZE, pageNumber * PAGE_SIZE) as s (`${s.projectId} ${s.service}`)}
        <li data-list-row class="flex flex-wrap items-center gap-3 px-3 py-1.5 text-sm">
          <span class="min-w-0 basis-48">
            <span class="break-all font-mono font-medium">{s.service}</span>
            <span class="block text-xs text-muted-foreground">{s.projectName ?? 'Project removed'}</span>
          </span>
          <span class="flex flex-1 basis-60 items-start gap-2">
            {#if s.status === 'anomalous'}
              <TriangleAlert class="mt-0.5 size-4 shrink-0 text-destructive-text" aria-hidden="true" />
              <span>
                {#each s.open as open (open.kind)}
                  <span class="block">{ANOMALY_LABELS[open.kind]} since <Timestamp value={open.since} precision="minute" /></span>
                {/each}
              </span>
            {:else if s.status === 'watching'}
              <CircleCheck class="mt-0.5 size-4 shrink-0 text-success-text" aria-hidden="true" />
              <span>{problem ? 'Nothing unusual when last judged' : 'Watching, nothing unusual'}</span>
            {:else if s.status === 'project_removed'}
              <span>Not watched: its project was removed</span>
            {:else}
              <Hourglass class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>
                {s.status === 'starting' ? 'Starting' : 'Learning what is usual'}{#if s.readyAt}, ready <Timestamp value={s.readyAt} precision="minute" />{/if}
              </span>
            {/if}
          </span>
          <span class="text-muted-foreground">
            {s.silence === 'told' ? 'A silence would be noticed now' : 'A silence would not be noticed now'}
            {#if s.delayMinutes}. Judged {s.delayMinutes} minutes late, because its logs arrive late{/if}
          </span>
        </li>
      {/each}
    </ul>
    <Pagination page={pageNumber} pageSize={PAGE_SIZE} total={filtered.length} onPageChange={(p) => (pageNumber = p)} />
  {/if}
  </div>
</ListPanel>
