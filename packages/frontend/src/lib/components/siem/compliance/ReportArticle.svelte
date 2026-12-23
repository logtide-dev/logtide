<!-- One article of the report, read from top to bottom: what it asks, how LogTide helps, its rules, what they found, what is missing. -->
<script lang="ts">
  import type { ComplianceControl, ComplianceFrameworkId } from '@logtide/shared';
  import StateBadge from '$lib/components/app/StateBadge.svelte';
  import { Button } from '$lib/components/ui/button';
  import {
    anchorOf,
    confirmedRules,
    duration,
    evidenceState,
    gapsOf,
    plural,
    ruleState,
    suggestedRules,
    type Obstacles,
  } from './report-model';
  import { controlWords } from './standards';

  interface Props {
    framework: ComplianceFrameworkId;
    control: ComplianceControl;
    obstacles: Obstacles;
    projectId?: string;
    canManage: boolean;
    onEditRules: () => void;
  }

  let { framework, control, obstacles, projectId, canManage, onEditRules }: Props = $props();

  // An article may hold thousands of rules: the screen shows a few, paper many, the CSV file all.
  const SHOWN = 5;
  const PRINTED = 200;
  const NAMED = 3;
  let showAll = $state(false);

  const id = $derived(anchorOf(control.id));
  const words = $derived(controlWords(framework, control.id));
  const evidence = $derived(evidenceState(control, obstacles));
  const rules = $derived(confirmedRules(control));
  const suggested = $derived(suggestedRules(control));
  const gaps = $derived(gapsOf(control, obstacles, projectId));
  const drawn = $derived(showAll ? rules : rules.slice(0, PRINTED));
  const incidents = $derived(control.incidentsOpen + control.incidentsClosed);
  const n = (value: number) => value.toLocaleString('en-US');

  const figures = $derived([
    { value: n(control.detections), label: control.detections === 1 ? 'Detection' : 'Detections' },
    { value: n(incidents), label: incidents === 1 ? 'Incident' : 'Incidents' },
    { value: n(control.incidentsClosed), label: 'Closed' },
    { value: duration(control.meanSecondsToClose), label: 'Mean time to close' },
  ]);

  const LABEL = 'text-sm font-semibold print:break-after-avoid';
  const LINK = 'text-primary-text hover:underline print:text-foreground';
</script>

<section aria-labelledby={id} class="space-y-4 px-4 py-6 md:px-6 print:px-0 print:[&:not(:first-child)]:break-before-page">
  <header class="space-y-2">
    <div class="flex flex-wrap items-start gap-x-3 gap-y-2">
      <h3 {id} tabindex="-1" class="min-w-0 scroll-mt-6 rounded-sm text-lg font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {control.id}
      </h3>
      <span class="pt-1"><StateBadge state={evidence.state} label={evidence.label} testid="evidence-state" /></span>
      <Button variant="outline" size="sm" class="ml-auto h-8 max-md:h-11 print:hidden" onclick={onEditRules}>
        {canManage ? 'Edit rules' : 'See tags'}{' '}<span class="sr-only">for {control.id}</span>
      </Button>
    </div>
    <p class="font-medium">{control.description}</p>
    <div class="max-w-prose space-y-1 text-sm">
      {#if words.asks}<p><span class="text-muted-foreground">Asks you to</span> {words.asks}</p>{/if}
      <p><span class="text-muted-foreground">How LogTide helps:</span> {words.helps}</p>
    </div>
  </header>

  {#if rules.length > 0 || suggested.length > 0}
    <div>
      <h4 class={LABEL}>Rules that help{rules.length > 0 ? ` (${n(rules.length)})` : ''}</h4>
      {#if rules.length > 0}
        <ul class="mt-1 divide-y divide-border text-sm">
          {#each drawn as rule, i (rule.ruleId)}
            {@const state = ruleState(rule, obstacles)}
            <li class="flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5 print:break-inside-avoid {showAll || i < SHOWN ? 'flex' : 'hidden print:flex'}">
              <a class="min-w-0 flex-1 basis-48 break-words hover:underline" href="/dashboard/security/rules/{rule.ruleId}">{rule.title}</a>
              <StateBadge state={state.state} label={state.label} />
            </li>
          {/each}
        </ul>
        {#if rules.length > SHOWN}
          <button type="button" class="{LINK} text-sm max-md:min-h-11 print:hidden" aria-expanded={showAll} onclick={() => (showAll = !showAll)}>
            {showAll ? 'Show fewer' : `Show all ${n(rules.length)} rules`}{' '}<span class="sr-only">for {control.id}</span>
          </button>
        {/if}
        {#if rules.length > drawn.length}
          <p class="hidden text-sm print:block">And {n(rules.length - drawn.length)} more rules. The CSV export lists them all.</p>
        {/if}
      {/if}
      {#if suggested.length > 0 && rules.length > 0}
        <p class="mt-2 text-xs text-muted-foreground">
          {plural(suggested.length, 'more rule is', 'more rules are')} suggested, and not counted until an owner or admin confirms.
          {#if canManage}
            <button type="button" class="{LINK} max-md:min-h-11 print:hidden" onclick={onEditRules}>Review{' '}<span class="sr-only">the suggestions for {control.id}</span></button>
          {/if}
        </p>
      {:else if suggested.length > 0}
        <p class="mt-1 text-sm text-muted-foreground">None confirmed yet.</p>
      {/if}
    </div>
  {/if}

  <div>
    <h4 class={LABEL}>What was found</h4>
    <dl class="mt-2 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4 print:grid-cols-4">
      {#each figures as figure (figure.label)}
        <div class="flex flex-col-reverse justify-end">
          <dt class="text-xs text-muted-foreground">{figure.label}</dt>
          <dd class="text-base font-semibold tabular-nums">{figure.value}</dd>
        </div>
      {/each}
    </dl>
    {#if control.incidentsFalsePositive > 0}
      <p class="mt-2 text-xs text-muted-foreground">
        {plural(control.incidentsFalsePositive, 'more incident was marked a false positive and is', 'more incidents were marked false positives and are')} not counted.
      </p>
    {/if}
  </div>

  <div>
    <h4 class={LABEL}>What is missing</h4>
    {#if gaps.length === 0}
      <p class="mt-1 text-sm text-muted-foreground">Nothing that LogTide can see.</p>
    {:else}
      <ul class="mt-1 list-disc space-y-2 pl-5 text-sm marker:text-warning-text">
        {#each gaps as gap (gap.kind)}
          <li class="print:break-inside-avoid">
            {gap.text}
            {#if gap.kind === 'no_rule' && canManage}
              <button type="button" class="{LINK} max-md:block max-md:min-h-11 print:hidden" onclick={onEditRules}>
                {suggested.length ? 'Review the suggestions' : 'Add a rule'}{' '}<span class="sr-only">for {control.id}</span>
              </button>
            {:else if gap.link}
              <a class="{LINK} print:hidden max-md:flex max-md:min-h-11 max-md:items-center" href={gap.link.href}>{gap.link.label}</a>
            {/if}
            {#if gap.rules.length > 0}
              <span class="block break-words text-muted-foreground">
                {#each gap.rules.slice(0, NAMED) as rule, i (rule.ruleId)}{i > 0 ? ', ' : ''}<a class="hover:underline" href="/dashboard/security/rules/{rule.ruleId}">{rule.title}</a>{/each}{gap.rules.length > NAMED ? ` and ${n(gap.rules.length - NAMED)} more` : ''}
              </span>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</section>
