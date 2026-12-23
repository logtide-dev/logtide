<!-- A detector at a glance: what it notices, and what it is doing about it now. -->
<script lang="ts">
  import type { SigmaRuleTestSummary } from '@logtide/shared';
  import type { Detector } from '$lib/api/detectors';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { actsNow, KIND_TEXT } from './detector-text';
  import { testResult } from './test-text';

  interface Props {
    detector: Detector;
    /** What it did in test: undefined while it is read, null when it cannot be. */
    summary: SigmaRuleTestSummary | null | undefined;
    /** Volume detectors only: when the background job last judged this one, null before the first time, undefined when not known. */
    lastPassAt?: string | null;
    /** The checks have a problem, told at the top of the page. */
    stale?: boolean;
  }

  let { detector, summary, lastPassAt, stale = false }: Props = $props();

  const live = $derived(detector.state === 'test' || detector.state === 'production');
</script>

<section class="space-y-2 rounded-lg border bg-card p-4 text-sm" aria-label="At a glance">
  <p class="text-base">{KIND_TEXT[detector.type].sees}</p>
  <p>
    {#if detector.state === 'test'}
      <span class="font-medium">In test:</span> records what it finds, tells nobody.
      {#if summary}
        {testResult(summary, detector.type === 'impossible_travel' && detector.opensIncident)}
      {:else if summary === undefined}
        Counting what it found.
      {:else}
        What it found could not be counted.
      {/if}
    {:else if detector.state === 'production'}
      <span class="font-medium">In production:</span> it acts on what it finds. {actsNow(detector)}
    {:else if detector.state === 'draft'}
      <span class="font-medium">Draft:</span> it does not look at anything yet. The next step is Test, where it records what it finds and tells nobody.
    {:else}
      <span class="font-medium">Off:</span> it does not look at anything. What it found is kept. To use it again it goes through Test.
    {/if}
  </p>
  {#if live}
    <p class="text-muted-foreground">
      {#if detector.lastFiredAt}
        Last fired <Timestamp value={detector.lastFiredAt} relative />.
      {:else}
        Has not fired yet.
      {/if}
      {#if lastPassAt}
        Last checked <Timestamp value={lastPassAt} relative />.
      {:else if lastPassAt === null}
        Not checked yet{stale ? '' : ': the first check comes within a few minutes'}.
      {/if}
    </p>
  {/if}
</section>
