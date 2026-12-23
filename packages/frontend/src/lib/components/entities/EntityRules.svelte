<!-- Why a score is what it is: one row per rule, its detections on request. -->
<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import type { EntityDetail } from '$lib/api/risk';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { detectionHref, sourceHref } from '$lib/components/siem/detections/detections-model';
  import { n, pointsText, tacticName } from './entity-text';
  import { listed, timesText, type RuleGroup } from './entity-summary';

  let { entity, groups }: { entity: EntityDetail; groups: RuleGroup[] } = $props();

  const FIRST = 10;
  const MORE = 20;

  /** Open rules, and how many of their detections are shown. */
  let open = $state<Record<string, number>>({});
  const toggle = (g: RuleGroup) => {
    if (open[g.key]) delete open[g.key];
    else open[g.key] = FIRST;
  };

  async function more(g: RuleGroup, event: MouseEvent) {
    const list = (event.currentTarget as HTMLElement).closest('[data-rule-detections]');
    const from = open[g.key];
    open[g.key] = from + MORE;
    await tick();
    // The button may be gone: the focus goes on with the first new one.
    list?.querySelectorAll<HTMLElement>('[data-detection-link]')[from]?.focus();
  }

  const total = $derived(groups.reduce((sum, g) => sum + g.points, 0) + entity.otherPoints);
  /** The largest one fills its bar, so that the eye finds what weighs most. */
  const largest = $derived(Math.max(1, ...groups.map((g) => g.points)));
  /** Points are whole numbers: an old repeat may be worth less than one. */
  const worth = (points: number) => (points === 0 ? 'under 1' : n(points));

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const snip = (s: unknown) => s as Snippet<[RuleGroup]>;
  const columns: DataTableColumn<RuleGroup>[] = [
    { key: 'rule', header: 'Rule', main: true, cell: snip(ruleCell) },
    { key: 'severity', header: 'Severity', priority: 2, fold: 'plain', cell: snip(severityCell) },
    { key: 'times', header: 'Times', class: 'text-right tabular-nums', priority: 1, cell: snip(timesCell) },
    { key: 'points', header: 'Points', priority: 0, cell: snip(pointsCell) },
    { key: 'first', header: 'First', priority: 4, cell: snip(firstCell) },
    { key: 'last', header: 'Last', priority: 3, cell: snip(lastCell) },
  ];
</script>

{#snippet title()}<h2 class="font-medium">Why the score is {n(entity.score)}</h2>{/snippet}

{#snippet ruleCell(g: RuleGroup)}
  <button
    type="button"
    class="block w-full rounded-sm text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
    aria-expanded={!!open[g.key]}
    onclick={() => toggle(g)}
  >
    {g.title}
  </button>
{/snippet}
{#snippet severityCell(g: RuleGroup)}<SeverityBadge kind="severity" value={g.severity} />{/snippet}
{#snippet timesCell(g: RuleGroup)}{n(g.count)}{/snippet}
{#snippet pointsCell(g: RuleGroup)}
  <div class="flex items-center gap-2">
    <span class="min-w-12 text-right font-semibold tabular-nums">{worth(g.points)}</span>
    <span class="h-1.5 w-20 overflow-hidden rounded-full bg-muted" aria-hidden="true">
      <span class="block h-full rounded-full bg-primary" style="width: {Math.max(3, Math.round((g.points / largest) * 100))}%"></span>
    </span>
  </div>
{/snippet}
{#snippet firstCell(g: RuleGroup)}<Timestamp value={g.first} precision="minute" />{/snippet}
{#snippet lastCell(g: RuleGroup)}<Timestamp value={g.last} precision="minute" />{/snippet}

{#snippet mobileRow(g: RuleGroup)}
  <div class="space-y-1 text-sm">
    {@render ruleCell(g)}
    <p class="flex flex-wrap items-center gap-x-3 gap-y-1">
      {@render severityCell(g)}
      <span><span class="font-semibold tabular-nums">{worth(g.points)}</span> {g.points === 1 || g.points === 0 ? 'point' : 'points'}, {timesText(g.count)}</span>
    </p>
    <p class="text-xs text-muted-foreground">
      {#if g.count > 1}{@render firstCell(g)} to {/if}{@render lastCell(g)}
    </p>
  </div>
{/snippet}

{#snippet detections(g: RuleGroup)}
  {@const href = sourceHref(g.sourceKind, g.ruleId)}
  {@const left = g.count - open[g.key]}
  <div class="space-y-2 bg-muted/30 p-3 text-sm max-md:mt-1 max-md:rounded-md" data-rule-detections>
    <p class="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
      <span>{g.count === 1 ? 'Its detection' : `${n(g.count)} detections, the newest first`}, on <span class="font-mono text-xs">{listed(g.services)}</span></span>
      {#if href}
        <a class="rounded-sm text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:py-2" {href}>
          Open the {g.sourceKind === 'detector' ? 'detector' : 'rule'}
        </a>
      {/if}
    </p>
    <ul aria-label="Detections of {g.title}" class="divide-y divide-border rounded-md border bg-card">
      {#each g.detections.slice(0, open[g.key]) as d (d.detectionId)}
        <li class="flex flex-wrap items-center gap-x-4 gap-y-0.5 px-3 py-1.5">
          <a
            data-detection-link
            class="rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:py-2"
            href={detectionHref(d.detectionId)}><span class="sr-only">Detection of </span><Timestamp value={d.at} precision="minute" /></a
          >
          <span class="font-mono text-xs text-muted-foreground">{d.service}</span>
          <span class="ml-auto tabular-nums">{worth(d.points)} {d.points > 1 ? 'points' : 'point'}</span>
          {#if d.incidentId}
            <a class="rounded-sm text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:py-2" href="/dashboard/incidents/{d.incidentId}">Open incident</a>
          {/if}
        </li>
      {/each}
    </ul>
    {#if left > 0}
      <Button variant="outline" size="sm" class="max-md:h-11" onclick={(e: MouseEvent) => more(g, e)}>
        Show more<span class="sr-only"> detections of {g.title}</span>
        <span class="font-normal text-muted-foreground">{n(left)} left</span>
      </Button>
    {/if}
  </div>
{/snippet}

{#snippet counting()}
  {#if groups.length > 0}
    <div class="space-y-1 text-sm text-muted-foreground">
      <p>When a rule fires again it counts less: the second time for half, the third for a third, and so on. Points also fade with time.</p>
      {#if entity.multiplier > 1}
        <p>
          <span class="font-medium text-foreground">Multiplied by {entity.multiplier}</span>: different rules saw different stages of an attack
          ({entity.tactics.map(tacticName).join(', ')}). The points below already include it.
        </p>
      {/if}
    </div>
  {/if}
{/snippet}

<ListPanel label="Why this score" heading={asSnippet(title)} notices={asSnippet(counting)}>
  {#if groups.length === 0}
    <p role="status" class="py-6 text-center text-sm text-muted-foreground">Nothing counts at the moment.</p>
  {:else}
    <DataTable
      label="Rules that make the score"
      {columns}
      rows={groups}
      rowKey={(g: RuleGroup) => g.key}
      mobileRow={snip(mobileRow)}
      onRowClick={toggle}
      expanded={(g: RuleGroup) => !!open[g.key]}
      detail={snip(detections)}
    />
  {/if}
  {#snippet footer()}
    {#if groups.length > 0 || entity.otherPoints > 0}
      <dl class="space-y-1 text-sm">
        {#if entity.otherContributions > 0}
          <div class="flex flex-wrap gap-x-4">
            <dt>{n(entity.otherContributions)} smaller {entity.otherContributions === 1 ? 'detection' : 'detections'}, not in the rows above</dt>
            <dd class="font-semibold tabular-nums">{pointsText(entity.otherPoints)}</dd>
          </div>
        {:else if entity.otherPoints > 0}
          <div class="flex gap-4"><dt>Lost in rounding above</dt><dd class="font-semibold tabular-nums">{pointsText(entity.otherPoints)}</dd></div>
        {/if}
        <div class="flex gap-4 font-semibold"><dt>Total</dt><dd class="tabular-nums">{pointsText(total)}</dd></div>
      </dl>
    {/if}
  {/snippet}
</ListPanel>
