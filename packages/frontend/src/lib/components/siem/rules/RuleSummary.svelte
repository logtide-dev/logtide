<!-- A rule in plain words: what it looks for, in which logs, whether it can find it, how often it fired. -->
<script lang="ts">
  import type { SigmaRuleDetail } from '@logtide/shared';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import MitreTacticBadge from '$lib/components/siem/shared/MitreTacticBadge.svelte';
  import MitreTechniqueBadge from '$lib/components/siem/shared/MitreTechniqueBadge.svelte';
  import { describeLogsource } from '$lib/components/siem/shared/plain-logsource';
  import ReadinessDetails from './ReadinessDetails.svelte';
  import RuleFiringChart from './RuleFiringChart.svelte';
  import { readinessView } from './readiness';
  import { sourceLabel } from './rule-source';

  let { rule }: { rule: SigmaRuleDetail } = $props();

  const test = $derived(rule.state === 'test');
  const hits = $derived((test ? rule.testHits7d : rule.hits7d) ?? 0);
  const LINK = 'underline underline-offset-2 hover:text-foreground';
</script>

<section aria-label="Summary" class="mb-6 rounded-lg border bg-card">
  <div class="grid gap-x-8 gap-y-4 p-4 md:grid-cols-[minmax(0,1fr)_17rem]">
    <dl class="grid grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-y-3">
      <dt class="text-muted-foreground">Looks for</dt>
      <dd class="min-w-0 break-words max-sm:mb-2">{rule.description || 'Nobody wrote a description. What it looks for is below.'}</dd>
      <dt class="text-muted-foreground">In these logs</dt>
      <dd class="min-w-0 break-words max-sm:mb-2">{describeLogsource(rule.logsource ?? {})}</dd>
      <dt class="text-muted-foreground">Can it match</dt>
      <dd class="min-w-0">
        <p class="mb-1 font-medium">{readinessView(rule).label}</p>
        <ReadinessDetails {rule} />
      </dd>
    </dl>
    <div class="space-y-3 text-sm">
      <p>
        {#if hits > 0}
          Fired <strong class="font-semibold tabular-nums">{hits.toLocaleString('en-US')}</strong>
          {hits === 1 ? 'time' : 'times'}{test ? ' in test' : ''} in the last 7 days{#if rule.lastFiredAt}, last
            <Timestamp value={rule.lastFiredAt} relative />{/if}.
        {:else if rule.lastFiredAt}
          Did not fire{test ? ' in test' : ''} in the last 7 days. Last time <Timestamp value={rule.lastFiredAt} />.
        {:else}
          Has never fired{test ? ' in test' : ''}.
        {/if}
      </p>
      <RuleFiringChart organizationId={rule.organizationId} ruleId={rule.id} {test} {hits} />
    </div>
  </div>
  <!-- The licence of the shared rules asks to keep who wrote them in sight. -->
  <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t px-4 py-2 text-xs text-muted-foreground">
    <span class="break-words">By <span class="text-foreground">{rule.attribution?.author ?? rule.author ?? 'Unknown'}</span></span>
    <span>From {sourceLabel(rule)}</span>
    {#if rule.attribution?.sourceUrl}
      <a href={rule.attribution.sourceUrl} target="_blank" rel="noopener noreferrer" class={LINK}>Original rule on SigmaHQ</a>
    {/if}
    {#if rule.attribution?.license}
      {#if rule.attribution.license.url}
        <a href={rule.attribution.license.url} target="_blank" rel="noopener noreferrer" class={LINK}>{rule.attribution.license.name}</a>
      {:else}
        <span>{rule.attribution.license.name}</span>
      {/if}
    {/if}
    {#if (rule.mitreTactics?.length ?? 0) > 0 || (rule.mitreTechniques?.length ?? 0) > 0}
      <span class="flex flex-wrap items-center gap-1.5">
        {#each rule.mitreTactics ?? [] as tactic (tactic)}<MitreTacticBadge {tactic} />{/each}
        {#each rule.mitreTechniques ?? [] as technique (technique)}<MitreTechniqueBadge {technique} compact />{/each}
      </span>
    {/if}
  </div>
</section>
