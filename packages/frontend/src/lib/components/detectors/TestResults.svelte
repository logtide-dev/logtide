<!-- What a detector in test found: read before it goes to production. -->
<script lang="ts">
  import { untrack } from 'svelte';
  import type { DetectionEvent, SigmaRuleTestSummary } from '@logtide/shared';
  import { detectionsAPI } from '$lib/api/detections';
  import DetectionItem from '$lib/components/siem/detections/DetectionItem.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import { Button } from '$lib/components/ui/button';
  import { testSentence } from './test-text';

  interface Props {
    organizationId: string;
    detectorId: string;
    summary: SigmaRuleTestSummary | null;
    opensIncident: boolean;
  }

  let { organizationId, detectorId, summary, opensIncident }: Props = $props();

  const SIZE = 10;
  let detections = $state<DetectionEvent[]>([]);
  let total = $state(0);
  let pageNumber = $state(1);
  let loading = $state(true);
  let error = $state('');

  async function load() {
    loading = true;
    error = '';
    try {
      const res = await detectionsAPI.list({
        organizationId,
        ruleIds: [detectorId],
        test: true,
        limit: SIZE,
        offset: (pageNumber - 1) * SIZE,
      });
      detections = res.detections;
      total = res.total;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not load what it found';
    } finally {
      loading = false;
    }
  }
  untrack(() => void load());
</script>

<section class="space-y-3" aria-label="Found in test">
  <h2 class="text-lg font-semibold">Found in test</h2>
  {#if summary}
    <p class="text-sm">{testSentence(summary, opensIncident)}</p>
    {#if summary.services.length > 0}
      <ul class="flex flex-wrap gap-2 text-xs">
        {#each summary.services as s (s.service)}
          <li class="rounded-full border border-border px-2.5 py-0.5">
            <span class="break-all font-mono">{s.service}</span> {s.detections.toLocaleString('en-US')}
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <p class="text-sm text-muted-foreground">The summary of the test is not available.</p>
  {/if}
  {#if error}
    <p role="alert" class="text-sm text-destructive-text">{error} <Button variant="link" onclick={load}>Retry</Button></p>
  {:else if loading && detections.length === 0}
    <p role="status" class="text-sm text-muted-foreground">Loading...</p>
  {:else if detections.length === 0}
    <p role="status" class="text-sm">
      Nothing yet. A quiet test can mean that all is well, or that the logs it needs are not arriving.
    </p>
  {:else}
    <ul class="space-y-2">
      {#each detections as detection (detection.id)}
        <DetectionItem {detection} />
      {/each}
    </ul>
    <Pagination
      page={pageNumber}
      pageSize={SIZE}
      {total}
      onPageChange={(p) => {
        pageNumber = p;
        void load();
      }}
    />
  {/if}
</section>
