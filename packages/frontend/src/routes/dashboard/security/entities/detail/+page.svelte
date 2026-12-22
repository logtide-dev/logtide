<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { riskAPI, type EntityDetail, type EntityRef, type EntityType, type RiskSettings } from '$lib/api/risk';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import { sourceHref } from '$lib/components/siem/detections/detections-model';
  import ScoreBar from '$lib/components/entities/ScoreBar.svelte';
  import TypeIcon from '$lib/components/entities/TypeIcon.svelte';
  import ScoreTrend from '$lib/components/entities/ScoreTrend.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import { TYPE_LABELS, changeText, n, pointsText, repeatText, tacticName } from '$lib/components/entities/entity-text';

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const type = $derived(page.url.searchParams.get('type') as EntityType | null);
  const value = $derived(page.url.searchParams.get('value') ?? '');
  const projectId = $derived(page.url.searchParams.get('projectId'));

  let entity = $state<EntityDetail | null>(null);
  let settings = $state<RiskSettings | null>(null);
  let error = $state('');
  let status = $state(0);

  // Reset and exclude are for owners and admins, as the server says.
  const canManage = $derived(!!settings?.canChangeEntities);

  const ref = (): EntityRef => ({
    organizationId: $currentOrganization!.id,
    projectId,
    type: type!,
    value,
  });

  let sequence = 0;
  async function load() {
    if (!$currentOrganization) return;
    const current = ++sequence;
    error = '';
    status = 0;
    if (!type || !value) {
      status = 404;
      error = 'This link does not name an entity.';
      return;
    }
    try {
      const [detail, next] = await Promise.all([riskAPI.entity(ref()), riskAPI.settings($currentOrganization.id)]);
      if (current !== sequence) return;
      entity = detail;
      settings = next;
    } catch (e) {
      if (current !== sequence) return;
      entity = null;
      status = (e as { status?: number }).status ?? 0;
      error = e instanceof Error ? e.message : 'Could not load the entity';
    }
  }

  $effect(() => {
    if (!browser || !$currentOrganization) return;
    page.url.search;
    $currentOrganization.id;
    untrack(load);
  });

  let resetOpen = $state(false);
  let reason = $state('');
  let excludeOpen = $state(false);

  async function reset() {
    try {
      await riskAPI.reset(ref(), reason.trim());
      toastStore.success('The score starts again from zero');
      reason = '';
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not reset the score');
      throw e;
    }
  }

  async function exclude() {
    try {
      await riskAPI.createGroup($currentOrganization!.id, {
        name: `Excluded: ${value}`.slice(0, 100),
        entityType: type!,
        members: [value],
        threshold: null,
        excluded: true,
      });
      toastStore.success('Excluded from the score');
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not exclude it');
      throw e;
    }
  }

  type Contribution = EntityDetail['contributions'][number];

  const total = $derived(
    entity ? entity.contributions.reduce((sum, c) => sum + c.points, 0) + entity.otherPoints : 0,
  );
  /** The largest one fills its bar, so that the eye finds what weighs most. */
  const largest = $derived(Math.max(1, ...(entity?.contributions ?? []).map((c) => c.points)));
  const openIncident = $derived(entity?.incidents.find((i) => i.status !== 'resolved' && i.status !== 'false_positive'));

  const standing = $derived.by(() => {
    if (!entity) return '';
    if (entity.excluded) return 'This entity is excluded: its score opens no incident.';
    const left = entity.threshold - entity.score;
    return left > 0 ? `${pointsText(left)} below the line that opens an incident.` : 'At or over the line that opens an incident.';
  });

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const snip = (s: unknown) => s as Snippet<[Contribution]>;
  const columns: DataTableColumn<Contribution>[] = $derived([
    { key: 'points', header: 'Points', class: 'w-36 whitespace-nowrap', cell: snip(pointsCell) },
    { key: 'what', header: 'What was found', class: 'w-full max-w-0 min-w-52', cell: snip(whatCell) },
    { key: 'severity', header: 'Severity', cell: snip(severityCell) },
    { key: 'when', header: 'When', class: 'whitespace-nowrap max-lg:hidden', cell: snip(whenCell) },
    { key: 'incident', header: 'Incident', class: 'whitespace-nowrap max-xl:hidden', cell: snip(incidentCell) },
  ]);
</script>

<svelte:head>
  <title>{value || 'Entity'} - LogTide</title>
</svelte:head>

{#snippet pointsCell(c: Contribution)}
  <div class="flex items-center gap-2">
    <span class="w-9 text-right font-semibold tabular-nums">{n(c.points)}<span class="sr-only"> points</span></span>
    <span class="h-1.5 w-16 overflow-hidden rounded-full bg-muted" aria-hidden="true">
      <span class="block h-full rounded-full bg-primary" style="width: {Math.max(3, Math.round((c.points / largest) * 100))}%"></span>
    </span>
  </div>
{/snippet}
{#snippet whatCell(c: Contribution)}
  {@const href = sourceHref(c.sourceKind, c.ruleId)}
  {#if href}
    <a class="block truncate font-medium hover:underline max-md:whitespace-normal max-md:break-words" title={c.ruleTitle} {href}>{c.ruleTitle}</a>
  {:else}
    <span class="block truncate font-medium max-md:whitespace-normal max-md:break-words" title={c.ruleTitle}>{c.ruleTitle}</span>
  {/if}
  <p class="truncate text-xs text-muted-foreground max-md:whitespace-normal">
    <span class="font-mono">{c.service}</span> · {repeatText(c.repeat)}
  </p>
{/snippet}
{#snippet severityCell(c: Contribution)}<SeverityBadge kind="severity" value={c.severity} />{/snippet}
{#snippet whenCell(c: Contribution)}<Timestamp value={c.at} precision="minute" />{/snippet}
{#snippet incidentCell(c: Contribution)}
  {#if c.incidentId}
    <a class="text-primary-text hover:underline" href="/dashboard/incidents/{c.incidentId}">Open incident</a>
  {:else}
    <span class="text-muted-foreground">None</span>
  {/if}
{/snippet}
{#snippet mobileRow(c: Contribution)}
  <div class="space-y-1.5 text-sm">
    {@render whatCell(c)}
    <p class="flex flex-wrap items-center gap-x-3 gap-y-1">{@render severityCell(c)} <span class="font-semibold tabular-nums">{pointsText(c.points)}</span></p>
    <p class="text-xs text-muted-foreground">
      {@render whenCell(c)}{#if c.incidentId}{' '}· {@render incidentCell(c)}{/if}
    </p>
  </div>
{/snippet}

{#snippet counting()}
  <div class="space-y-1 text-sm">
    {#if entity!.multiplier > 1}
      <p>
        The points are multiplied by {entity!.multiplier}, because different rules point at different attack stages
        ({entity!.tactics.map(tacticName).join(', ')}). This is already in the points below.
      </p>
    {/if}
    <details>
      <summary class="cursor-pointer rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 max-md:content-center">
        How points are counted
      </summary>
      <ul class="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
        <li>Each detection brings points by severity: Info 1, Low 6, Medium 15, High 40, Critical 100.</li>
        <li>The same rule counts again for a half, then a third, and so on.</li>
        <li>Points halve every 24 hours and are gone after 7 days.</li>
        <li>File changes reported by Wazuh below high count as one rule.</li>
        <li>A detection marked false positive on its incident counts nothing.</li>
      </ul>
    </details>
  </div>
{/snippet}

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  {#if error}
    <EmptyState
      variant="error"
      title={status === 403 ? 'You cannot see this score' : status === 404 ? 'No score here' : 'Could not load the entity'}
      description={error}
    >
      {#snippet actions()}
        {#if status !== 403 && status !== 404}<Button variant="outline" onclick={load}>Retry</Button>{/if}
        <Button variant="ghost" href="/dashboard/security/entities">All entities</Button>
      {/snippet}
    </EmptyState>
  {:else if !entity}
    <PageSkeleton label="Loading..." rows={3} rowClass="h-64" />
  {:else}
    <SecurityHeader
      section="entities"
      title={entity.value}
      description={entity.type === 'user'
        ? 'A sum of signals about an account. It says nothing about the person behind it: read the detections before drawing conclusions.'
        : 'A sum of signals about this entity, not a verdict. Read the detections before drawing conclusions.'}
      breadcrumbs={[{ label: 'Entities', href: '/dashboard/security/entities' }, { label: entity.value }]}
      primary={openIncident ? asSnippet(incidentButton) : undefined}
      more={canManage
        ? [
            entity.excluded
              ? { label: 'Manage exclusions', href: '/dashboard/security/entities/settings' }
              : { label: 'Exclude from the score', onSelect: () => (excludeOpen = true) },
            { label: 'Reset score', onSelect: () => (resetOpen = true) },
          ]
        : []}
    >
      {#snippet meta()}
        <span class="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <TypeIcon type={entity!.type} />{TYPE_LABELS[entity!.type]}{entity!.excluded ? ', excluded' : ''}
        </span>
      {/snippet}
    </SecurityHeader>

    <div class="space-y-4">
      <section class="grid gap-6 rounded-lg border bg-card p-4 lg:grid-cols-[18rem_minmax(0,1fr)]" aria-label="Score">
        <div class="space-y-3 text-sm">
          <div class="space-y-2">
            <p>
              <span class="text-3xl font-semibold tabular-nums">{n(entity.score)}</span>
              <span class="text-muted-foreground">{entity.score === 1 ? 'point' : 'points'}, incident at {n(entity.threshold)}</span>
            </p>
            <ScoreBar score={entity.score} threshold={entity.threshold} />
            <p>{standing}</p>
          </div>
          <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
            <dt class="text-muted-foreground">Change</dt>
            <dd>{changeText(entity.score, entity.previousScore)}</dd>
            <dt class="text-muted-foreground">Since</dt>
            <dd>Counting from <Timestamp value={entity.countingFrom} precision="minute" /></dd>
            {#if entity.incidents.length > 0}
              <dt class="text-muted-foreground">Incidents</dt>
              <dd>
                <ul aria-label="Incidents" class="space-y-1">
                  {#each entity.incidents as incident (incident.id)}
                    <li>
                      <a class="break-words text-primary-text hover:underline" href="/dashboard/incidents/{incident.id}">{incident.title}</a>
                      <span class="text-muted-foreground">({incident.status.replace('_', ' ')})</span>
                    </li>
                  {/each}
                </ul>
              </dd>
            {/if}
          </dl>
          {#if entity.pointsElsewhere}
            <p class="text-muted-foreground">
              {n(entity.pointsElsewhere)} of these points are in open incidents about something else. They do not open another one.
            </p>
          {/if}
          {#if entity.partial}
            <p class="rounded-md border border-warning/50 bg-warning/10 px-3 py-2">
              Partial: the database did not answer in time for all of this entity's detections, so only the newest 20,000 are
              counted here. The number is not exact, and only a critical detection opens an incident.
            </p>
          {/if}
        </div>
        <div class="min-w-0">
          <h2 class="mb-2 text-sm font-medium">Last 7 days</h2>
          {#if entity.history.length > 0}
            <ScoreTrend history={entity.history} threshold={entity.threshold} />
          {:else}
            <p class="text-sm text-muted-foreground">Too many detections to draw the trend.</p>
          {/if}
        </div>
      </section>

      <ListPanel label="Contributions" heading={asSnippet(whyTitle)} notices={asSnippet(counting)}>
        {#if entity.contributions.length === 0}
          <p role="status" class="py-6 text-center text-sm text-muted-foreground">Nothing counts at the moment.</p>
        {:else}
          <DataTable {columns} rows={entity.contributions} rowKey={(c: Contribution) => c.detectionId} mobileRow={snip(mobileRow)} />
        {/if}
        {#snippet footer()}
          {#if entity!.contributions.length > 0}
            <dl class="space-y-1 text-sm">
              {#if entity!.otherContributions > 0}
                <div class="flex gap-4">
                  <dt>{n(entity!.otherContributions)} smaller detections not listed</dt>
                  <dd class="font-semibold tabular-nums">{pointsText(entity!.otherPoints)}</dd>
                </div>
              {/if}
              <div class="flex gap-4 font-semibold"><dt>Total</dt><dd class="tabular-nums">{pointsText(total)}</dd></div>
            </dl>
          {/if}
        {/snippet}
      </ListPanel>

      {#if entity.resets.length > 0}
        <ListPanel label="Resets" heading={asSnippet(resetsTitle)}>
          <ul class="divide-y divide-border rounded-md border text-sm">
            {#each entity.resets as r (r.at)}
              <li class="px-3 py-2"><Timestamp value={r.at} precision="minute" />: {r.reason ?? 'No reason given'}</li>
            {/each}
          </ul>
        </ListPanel>
      {/if}
    </div>
  {/if}
</div>

{#snippet incidentButton()}
  <Button size="sm" class="max-md:h-11 max-md:flex-1" href="/dashboard/incidents/{openIncident!.id}">Open its incident</Button>
{/snippet}
{#snippet whyTitle()}<h2 class="font-medium">Why the score is {n(entity!.score)}</h2>{/snippet}
{#snippet resetsTitle()}<h2 class="font-medium">Resets</h2>{/snippet}

<ConfirmDialog
  bind:open={resetOpen}
  title="Reset score"
  description="The points gathered so far stop counting. Detections and incidents stay. To open an incident again the score must reach the line from zero."
  confirmLabel="Reset score"
  destructive={false}
  confirmDisabled={!reason.trim()}
  onConfirm={reset}
>
  <div class="space-y-1">
    <Label for="reset-reason">Why (kept with the reset)</Label>
    <Textarea id="reset-reason" bind:value={reason} maxlength={500} />
  </div>
</ConfirmDialog>
<ConfirmDialog
  bind:open={excludeOpen}
  title="Exclude from the score"
  description="It leaves the list and its score opens no incident, in every project. Rules and their incidents work as before. You can undo this in the score settings."
  confirmLabel="Exclude"
  destructive={false}
  onConfirm={exclude}
/>
