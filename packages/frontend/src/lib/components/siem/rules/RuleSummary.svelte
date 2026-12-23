<!-- A rule at a glance: what it looks for, where, whether it works, how often it fired. The rest is in the closed Details. -->
<script lang="ts">
  import { untrack } from 'svelte';
  import type { SigmaRuleDetail, SigmaRuleTestSummary } from '@logtide/shared';
  import { sigmaTestingAPI } from '$lib/api/sigma-testing';
  import FoldSection from '$lib/components/app/FoldSection.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import MitreTacticBadge from '$lib/components/siem/shared/MitreTacticBadge.svelte';
  import MitreTechniqueBadge from '$lib/components/siem/shared/MitreTechniqueBadge.svelte';
  import { describeLogsource } from '$lib/components/siem/shared/plain-logsource';
  import { referenceLabel } from '$lib/components/siem/shared/reference-label';
  import ReadinessDetails from './ReadinessDetails.svelte';
  import RuleDefinition from './RuleDefinition.svelte';
  import RuleFiringChart from './RuleFiringChart.svelte';
  import { glance } from './glance';
  import { readinessProblem, readinessView } from './readiness';
  import { sourceLabel } from './rule-source';
  import { testLine } from './test-figures';
  import { extractReferences } from './yaml-references';

  interface Props {
    rule: SigmaRuleDetail;
    /** The projects it runs in, in words. */
    projects: string;
  }

  let { rule, projects }: Props = $props();

  const test = $derived(rule.state === 'test');
  const hits = $derived((test ? rule.testHits7d : rule.hits7d) ?? 0);
  const items = $derived(glance(rule.detection));
  const references = $derived(extractReferences(rule.yaml));
  const readiness = $derived(readinessView(rule));
  const LINK = 'break-all underline underline-offset-2 hover:text-foreground';

  // What it did in test, for the one line that says it.
  let tried = $state.raw<SigmaRuleTestSummary | null>(null);
  let failed = $state(false);
  let sequence = 0;
  const testKey = $derived(test ? `${rule.organizationId} ${rule.id} ${hits}` : null);
  $effect(() => {
    if (!testKey) return;
    const current = ++sequence;
    const { id, organizationId } = untrack(() => rule);
    sigmaTestingAPI
      .testSummary(id, organizationId)
      .then((res) => {
        if (current !== sequence) return;
        tried = res.summary;
        failed = false;
      })
      .catch(() => {
        if (current === sequence) failed = true;
      });
  });
</script>

<section aria-label="At a glance" class="rounded-lg border bg-card">
  <div class="grid gap-x-8 gap-y-4 p-4 md:grid-cols-[minmax(0,1fr)_17rem]">
    <div class="min-w-0 space-y-2 text-sm">
      {#if items}
        <p class="break-words text-base">
          Fires when
          {#each items as item, i (i)}
            {#if i > 0}and{/if}
            <span class="font-medium">{item.field ?? 'the log'}</span>
            {item.how}
            {#each item.values as value, v (v)}
              <span class="break-all rounded bg-muted px-1 py-0.5 font-mono text-sm">{value.length > 80 ? `${value.slice(0, 80)}...` : value}</span>{v < item.values.length - 1 || item.more > 0 ? ', ' : ''}
            {/each}
            {#if item.more > 0}<span class="whitespace-nowrap">+{item.more.toLocaleString('en-US')}</span>{/if}
          {/each}
        </p>
        {#if rule.description}<p class="line-clamp-2 break-words text-muted-foreground">{rule.description}</p>{/if}
      {:else}
        <p class="line-clamp-3 break-words text-base">{rule.description || 'Fires when several conditions are true together.'}</p>
        <p class="text-muted-foreground">Its conditions are in Details.</p>
      {/if}
      <p>{describeLogsource(rule.logsource ?? {})}, in {projects}.</p>
      {#if test}
        <p>{tried ? testLine(tried) : failed ? 'Could not load what it did in test.' : 'Reading what it did in test.'} It tells nobody.</p>
      {/if}
      {#if !readinessProblem(rule)}
        <p class="text-muted-foreground">
          {#if readiness.key === 'can_match'}Your logs have what it reads.{:else}{readiness.what}{/if}
        </p>
      {/if}
    </div>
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

  <!-- The licence of the shared rules asks to keep who wrote them in sight: only those say it out here. -->
  {#if rule.attribution?.license}
    <p class="flex flex-wrap gap-x-3 gap-y-1 px-4 pb-3 text-xs text-muted-foreground">
      <span class="break-words">By {rule.attribution.author ?? rule.author ?? 'an unknown author'}</span>
      {#if rule.attribution.sourceUrl}
        <a href={rule.attribution.sourceUrl} target="_blank" rel="noopener noreferrer" class={LINK}>Original rule on SigmaHQ</a>
      {/if}
      {#if rule.attribution.license.url}
        <a href={rule.attribution.license.url} target="_blank" rel="noopener noreferrer" class={LINK}>{rule.attribution.license.name}</a>
      {:else}
        <span>{rule.attribution.license.name}</span>
      {/if}
    </p>
  {/if}

  <FoldSection id="rule-looks" title="Details" note="Every condition, the author and the technique" inset>
    <div class="space-y-4 px-1 text-sm">
      <RuleDefinition detection={rule.detection} />
      <dl class="grid gap-x-4 gap-y-1.5 border-t pt-3 sm:grid-cols-[10rem_minmax(0,1fr)] [&_dd]:min-w-0 [&_dd]:break-words [&_dd]:max-sm:mb-2 [&_dt]:text-muted-foreground">
        {#if rule.description}<dt>Description</dt><dd class="whitespace-pre-line">{rule.description}</dd>{/if}
        <dt>Can it match</dt>
        <dd><p class="font-medium">{readiness.label}</p><ReadinessDetails {rule} /></dd>
        <dt>Author</dt>
        <dd>{rule.attribution?.author ?? rule.author ?? 'Unknown'}</dd>
        <dt>Comes from</dt>
        <dd>
          {sourceLabel(rule)}{#if rule.attribution?.sourceUrl && !rule.attribution.license}, <a href={rule.attribution.sourceUrl} target="_blank" rel="noopener noreferrer" class={LINK}>original rule</a>{/if}
        </dd>
        {#if (rule.mitreTactics?.length ?? 0) > 0 || (rule.mitreTechniques?.length ?? 0) > 0}
          <dt>Tactic and technique</dt>
          <dd class="flex flex-wrap items-center gap-1.5">
            {#each rule.mitreTactics ?? [] as tactic (tactic)}<MitreTacticBadge {tactic} />{/each}
            {#each rule.mitreTechniques ?? [] as technique (technique)}<MitreTechniqueBadge {technique} compact />{/each}
          </dd>
        {/if}
        <dt>Date</dt>
        <dd>{rule.date?.replace(/T.*$/, '') ?? 'Unknown'}</dd>
        {#if rule.status}<dt>Maturity, says its author</dt><dd>{rule.status}</dd>{/if}
        {#if references.length > 0}
          <dt>References</dt>
          <dd class="flex flex-wrap gap-x-4 gap-y-1">
            {#each references as url (url)}
              <a href={url} target="_blank" rel="noopener noreferrer" class={LINK}>{referenceLabel(url)}</a>
            {/each}
          </dd>
        {/if}
      </dl>
    </div>
  </FoldSection>
</section>
