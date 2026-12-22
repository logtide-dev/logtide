<!-- What a detector found: in test, read before it goes to production; afterwards, its detections. -->
<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import type { DetectionEvent, SigmaRuleTestSummary } from '@logtide/shared';
  import { detectionsAPI } from '$lib/api/detections';
  import DetectionItem from '$lib/components/siem/detections/DetectionItem.svelte';
  import { detectionsHref } from '$lib/components/siem/detections/detections-model';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import { Button } from '$lib/components/ui/button';
  import { testSentence } from './test-text';

  interface Props {
    organizationId: string;
    detectorId: string;
    summary: SigmaRuleTestSummary | null;
    opensIncident: boolean;
    /** It is in test: what it finds is kept apart. */
    test: boolean;
  }

  let { organizationId, detectorId, summary, opensIncident, test }: Props = $props();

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
        test,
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
  const asSnippet = (s: unknown) => s as Snippet;
</script>

{#snippet title()}<h2 class="font-medium">{test ? 'Found in test' : 'What it found'}</h2>{/snippet}
{#snippet sentence()}
  {#if summary}
    <p class="text-sm">{testSentence(summary, opensIncident)}</p>
    {#if summary.services.length > 0}
      <ul class="mt-1.5 flex flex-wrap gap-2 text-xs">
        {#each summary.services as s (s.service)}
          <li class="rounded-full border px-2.5 py-0.5">
            <span class="break-all font-mono">{s.service}</span> {s.detections.toLocaleString('en-US')}
          </li>
        {/each}
      </ul>
    {/if}
  {:else}
    <p class="text-sm text-muted-foreground">The summary of the test is not available.</p>
  {/if}
{/snippet}

<ListPanel
  label={test ? 'Found in test' : 'What it found'}
  heading={asSnippet(title)}
  note={!error && total > 0 ? `${total.toLocaleString('en-US')} ${total === 1 ? 'detection' : 'detections'}` : undefined}
  notices={test ? asSnippet(sentence) : undefined}
>
  {#snippet controls()}
    {#if total > 0}
      <a class="text-sm text-primary-text hover:underline" href={detectionsHref({ ruleId: detectorId, test })}>Open in Detections</a>
    {/if}
  {/snippet}
  {#if error}
    <p role="alert" class="text-sm text-destructive-text">{error} <Button variant="link" onclick={load}>Retry</Button></p>
  {:else if loading && detections.length === 0}
    <div class="space-y-2" aria-busy="true">
      <span role="status" class="sr-only">Loading...</span>
      <Skeleton class="w-full" height="5.5rem" />
      <Skeleton class="w-full" height="5.5rem" />
    </div>
  {:else if detections.length === 0}
    <EmptyState
      variant="no-data"
      title="Nothing yet"
      description={test
        ? 'A quiet test can mean that all is well, or that the logs it needs are not arriving.'
        : 'What it finds is listed here.'}
    />
  {:else}
    <ul class="space-y-2">
      {#each detections as detection (detection.id)}
        <DetectionItem {detection} />
      {/each}
    </ul>
  {/if}
  {#snippet footer()}
    {#if !error}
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
  {/snippet}
</ListPanel>
