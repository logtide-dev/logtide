<!-- What a log volume detector is doing, service by service: the ones with something to say first, the rest on request. -->
<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import ListKeys from '$lib/components/app/ListKeys.svelte';
  import type { Snippet } from 'svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import type { VolumeStatus } from '$lib/api/detectors';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import Hourglass from '@lucide/svelte/icons/hourglass';
  import { ANOMALY_LABELS, servicesInWords } from './detector-text';

  interface Props {
    status: VolumeStatus;
    /** The checks have a problem, told at the top of the page: nothing here is of now. */
    stale: boolean;
  }

  let { status, stale }: Props = $props();

  const PAGE_SIZE = 50;
  const FEW = 5;
  let all = $state(false);
  let search = $state('');
  let pageNumber = $state(1);

  const filtered = $derived.by(() => {
    const q = search.trim().toLowerCase();
    const order = { anomalous: 0, project_removed: 1, starting: 2, learning: 2, watching: 3 };
    return status.services
      .filter((s) => !q || `${s.service} ${s.projectName ?? ''}`.toLowerCase().includes(q))
      .sort((a, b) => order[a.status] - order[b.status] || a.service.localeCompare(b.service));
  });
  const shown = $derived(all ? filtered.slice((pageNumber - 1) * PAGE_SIZE, pageNumber * PAGE_SIZE) : filtered.slice(0, FEW));
  const asSnippet = (s: unknown) => s as Snippet;

  let list = $state<HTMLElement | null>(null);
</script>

{#snippet title()}<h2 class="font-medium">Watched services</h2>{/snippet}

<ListPanel label="Watched services" heading={asSnippet(title)} note={servicesInWords(status.services)}>
  <div class="space-y-3">
    {#if all && status.services.length > PAGE_SIZE}
      <div class="relative md:w-64"><Input {@attach shortcutKey(PAGE_KEYS.search, 'Search watched services')} aria-label="Search watched services" placeholder="Search services" bind:value={search} oninput={() => (pageNumber = 1)} /></div>
    {/if}
    <ListKeys {list} />
    <ul bind:this={list} class="divide-y divide-border rounded-md border">
      {#each shown as s (`${s.projectId} ${s.service}`)}
        <li data-list-row class="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-1.5 text-sm">
          <span class="min-w-0 basis-64">
            <span class="break-all font-mono font-medium">{s.service}</span>
            <span class="ml-1 text-xs text-muted-foreground">{s.projectName ?? 'Project removed'}</span>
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
              <span>{stale ? 'Nothing unusual when last judged' : 'Watching, nothing unusual'}</span>
            {:else if s.status === 'project_removed'}
              <span>Not watched: its project was removed</span>
            {:else}
              <Hourglass class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>
                {s.status === 'starting' ? 'Starting' : 'Learning what is usual'}{#if s.readyAt}, ready <Timestamp value={s.readyAt} precision="minute" />{/if}
              </span>
            {/if}
          </span>
          {#if (s.status === 'watching' && s.silence !== 'told') || s.delayMinutes}
            <span class="text-xs text-muted-foreground">
              {#if s.status === 'watching' && s.silence !== 'told'}A silence would not be noticed now.{/if}
              {#if s.delayMinutes}Judged {s.delayMinutes} minutes late: its logs arrive late.{/if}
            </span>
          {/if}
        </li>
      {/each}
    </ul>
    {#if all}
      <Pagination page={pageNumber} pageSize={PAGE_SIZE} total={filtered.length} onPageChange={(p) => (pageNumber = p)} />
    {:else if filtered.length > FEW}
      <Button variant="ghost" size="sm" class="max-md:h-11" onclick={() => (all = true)}>
        Show all {filtered.length.toLocaleString('en-US')} services
      </Button>
    {/if}
    {#if status.retention.shorterThanHistory}
      <p class="text-xs text-muted-foreground">
        Logs are kept {status.retention.days} days. Only the counts per 15 minutes are kept longer, to know what is usual.
      </p>
    {/if}
  </div>
</ListPanel>
