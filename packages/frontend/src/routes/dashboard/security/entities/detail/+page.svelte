<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { riskAPI, type EntityDetail, type EntityRef, type EntityType, type RiskSettings } from '$lib/api/risk';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import SeverityBadge from '$lib/components/siem/shared/SeverityBadge.svelte';
  import ScoreTrend from '$lib/components/entities/ScoreTrend.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import { TYPE_LABELS, changeText, n, repeatText, tacticName } from '$lib/components/entities/entity-text';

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

  const sum = (detail: EntityDetail) =>
    detail.contributions.reduce((total, c) => total + c.points, 0) + detail.otherPoints;
</script>

<svelte:head>
  <title>{value || 'Entity'} - LogTide</title>
</svelte:head>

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
    <p role="status" class="text-sm text-muted-foreground">Loading...</p>
  {:else}
    <PageHeader
      title={entity.value}
      description={entity.type === 'user'
        ? 'A sum of signals about an account. It says nothing about the person behind it: read the detections before drawing conclusions.'
        : 'A sum of signals about this entity, not a verdict. Read the detections before drawing conclusions.'}
      breadcrumbs={[{ label: 'Entities', href: '/dashboard/security/entities' }, { label: entity.value }]}
    >
      {#snippet meta()}
        <span class="text-sm text-muted-foreground">{TYPE_LABELS[entity!.type]}{entity!.excluded ? ', excluded' : ''}</span>
      {/snippet}
      {#snippet actions()}
        {#if canManage}
          <Button variant="outline" class="max-md:flex-1" onclick={() => (resetOpen = true)}>Reset score</Button>
          {#if !entity!.excluded}
            <Button variant="outline" class="max-md:flex-1" onclick={() => (excludeOpen = true)}>Exclude</Button>
          {:else}
            <Button variant="outline" class="max-md:flex-1" href="/dashboard/security/entities/settings">Manage exclusions</Button>
          {/if}
        {/if}
      {/snippet}
    </PageHeader>

    <div class="space-y-8">
      <section class="space-y-3 rounded-lg border border-border bg-card p-4" aria-label="Score">
        <p>
          <span class="text-3xl font-semibold tabular-nums">{n(entity.score)}</span>
          <span class="text-muted-foreground">points. An incident opens at {n(entity.threshold)}. {changeText(entity.score, entity.previousScore)}.</span>
        </p>
        {#if entity.partial}
          <p class="text-sm font-medium">
            Partial: the database did not answer in time for all of this entity's detections, so only the newest 20,000 are
            counted here. The number is not exact, and only a critical detection opens an incident.
          </p>
        {/if}
        {#if entity.pointsElsewhere}
          <p class="text-sm text-muted-foreground">
            {n(entity.pointsElsewhere)} of these points are in open incidents about something else. They do not open another one.
          </p>
        {/if}
        {#if entity.excluded}
          <p class="text-sm">This entity is excluded: its score opens no incident.</p>
        {/if}
        {#if entity.history.length > 0}
          <ScoreTrend history={entity.history} threshold={entity.threshold} />
        {:else}
          <p class="text-sm text-muted-foreground">Too many detections to draw the trend.</p>
        {/if}
        <p class="text-sm text-muted-foreground">Counting since <Timestamp value={entity.countingFrom} precision="minute" />.</p>
        {#if entity.incidents.length > 0}
          <ul class="text-sm" aria-label="Incidents">
            {#each entity.incidents as incident (incident.id)}
              <li><a class="underline" href="/dashboard/incidents/{incident.id}">{incident.title}</a> ({incident.status.replace('_', ' ')})</li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="space-y-3" aria-label="Contributions">
        <h2 class="text-lg font-semibold">What makes this number</h2>
        <p class="text-sm text-muted-foreground">
          Each detection brings points by severity: Info 1, Low 6, Medium 15, High 40, Critical 100. The same rule counts
          again for a half, then a third, and so on. Points halve every 24 hours and are gone after 7 days.
          {#if entity.multiplier > 1}
            Here the points are multiplied by {entity.multiplier}, because different rules point at different attack stages
            ({entity.tactics.map(tacticName).join(', ')}). This is already in the points below.
          {/if}
          File changes reported by Wazuh below high count as one rule. A detection marked false positive on its incident
          counts nothing.
        </p>
        {#if entity.contributions.length === 0}
          <p role="status" class="text-sm">Nothing counts at the moment.</p>
        {:else}
          <ul class="divide-y divide-border rounded-md border border-border text-sm">
            {#each entity.contributions as c (c.detectionId)}
              <li class="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2">
                <SeverityBadge severity={c.severity} size="sm" />
                <span class="min-w-0 flex-1 basis-60">
                  <span class="break-words font-medium">{c.ruleTitle}</span>
                  <span class="block text-muted-foreground">
                    {c.service}, <Timestamp value={c.at} precision="minute" />. {repeatText(c.repeat)}.
                    {#if c.incidentId}<a class="underline" href="/dashboard/incidents/{c.incidentId}">Incident</a>{/if}
                  </span>
                </span>
                <span class="ml-auto font-semibold tabular-nums">{n(c.points)}<span class="sr-only"> points</span></span>
              </li>
            {/each}
            {#if entity.otherContributions > 0}
              <li class="flex justify-between gap-4 px-3 py-2">
                <span>{n(entity.otherContributions)} smaller detections not listed</span>
                <span class="font-semibold tabular-nums">{n(entity.otherPoints)}</span>
              </li>
            {/if}
            <li class="flex justify-between gap-4 bg-muted/50 px-3 py-2 font-semibold">
              <span>Total</span>
              <span class="tabular-nums">{n(sum(entity))}</span>
            </li>
          </ul>
        {/if}
      </section>

      {#if entity.resets.length > 0}
        <section class="space-y-2" aria-label="Resets">
          <h2 class="text-lg font-semibold">Resets</h2>
          <ul class="text-sm">
            {#each entity.resets as r (r.at)}
              <li><Timestamp value={r.at} precision="minute" />: {r.reason ?? 'No reason given'}</li>
            {/each}
          </ul>
        </section>
      {/if}
    </div>
  {/if}
</div>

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
