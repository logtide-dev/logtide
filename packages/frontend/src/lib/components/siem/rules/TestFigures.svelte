<script lang="ts">
  import type { SigmaRuleTestSummary } from '@logtide/shared';
  import { formatDateTime } from '$lib/utils/datetime';
  import { testFigures } from './test-figures';

  let { summary }: { summary: SigmaRuleTestSummary } = $props();

  const figures = $derived(testFigures(summary));
</script>

<dl class="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
  <div>
    <dt class="text-muted-foreground">In test</dt>
    <dd>{figures.inTest}</dd>
  </div>
  <div>
    <dt class="text-muted-foreground">Matches</dt>
    <dd>
      {#if summary.detections === 0}
        <span class="font-medium">{figures.matches}</span>
      {:else}
        {figures.matches}
        {#if summary.lastDetectionAt}, last {formatDateTime(summary.lastDetectionAt)}{/if}
      {/if}
    </dd>
  </div>
  {#if summary.detections > 0}
    <div>
      <dt class="text-muted-foreground">Services</dt>
      <dd class="break-words">
        {summary.services.map((s) => `${s.service} (${s.detections.toLocaleString('en-US')})`).join(', ')}
      </dd>
    </div>
    <div>
      <dt class="text-muted-foreground">Incidents</dt>
      <dd>{figures.incidents}</dd>
    </div>
  {/if}
</dl>
