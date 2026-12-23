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
  import Notice from '$lib/components/app/Notice.svelte';
  import FoldSection from '$lib/components/app/FoldSection.svelte';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import { projectsAPI } from '$lib/api/projects';
  import { detectionsHref } from '$lib/components/siem/detections/detections-model';
  import EntityIncidents from '$lib/components/entities/EntityIncidents.svelte';
  import EntityRules from '$lib/components/entities/EntityRules.svelte';
  import { firedText, groupByRule, incidentsOf, nextStep, scoreText } from '$lib/components/entities/entity-summary';
  import ScoreBar from '$lib/components/entities/ScoreBar.svelte';
  import TypeIcon from '$lib/components/entities/TypeIcon.svelte';
  import ScoreTrend from '$lib/components/entities/ScoreTrend.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import { TYPE_LABELS, changeText, n } from '$lib/components/entities/entity-text';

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

  const groups = $derived(groupByRule(entity?.contributions ?? []));
  const incidents = $derived(entity ? incidentsOf(entity) : { open: [], closed: [], cut: false });
  /** One open incident and nothing else: the button of the header says it all. */
  const onlyOne = $derived(incidents.open.length === 1 && incidents.closed.length === 0);
  const newestOpen = $derived(incidents.open[0]);

  let projects = $state.raw<{ id: string; name: string }[]>([]);
  $effect(() => {
    const id = $currentOrganization?.id;
    if (!browser || !id) return;
    projectsAPI
      .getProjects(id)
      .then((r) => (projects = r.projects))
      .catch(() => (projects = []));
  });
  const projectName = $derived(entity?.projectId ? (projects.find((p) => p.id === entity!.projectId)?.name ?? 'Unknown project') : 'No project');

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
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
    <PageSkeleton label="Loading..." rows={3} rowClass="h-64" />
  {:else}
    <SecurityHeader
      section="entities"
      title={entity.value}
      breadcrumbs={[{ label: 'Entities', href: '/dashboard/security/entities' }, { label: entity.value }]}
      primary={newestOpen ? asSnippet(incidentButton) : undefined}
      more={[
        { label: 'Its detections', href: detectionsHref({ entity: { type: entity.type, value: entity.value } }) },
        ...(canManage
          ? [
              entity.excluded
                ? { label: 'Manage exclusions', href: '/dashboard/security/entities/settings' }
                : { label: 'Exclude from the score', onSelect: () => (excludeOpen = true) },
              { label: 'Reset score', onSelect: () => (resetOpen = true) },
              ...(entity.excluded ? [] : [{ label: 'Score settings', href: '/dashboard/security/entities/settings' }]),
            ]
          : []),
      ]}
    >
      {#snippet meta()}
        <span class="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <TypeIcon type={entity!.type} />{TYPE_LABELS[entity!.type]}{entity!.excluded ? ', excluded' : ''}
        </span>
      {/snippet}
    </SecurityHeader>

    <div class="space-y-4">
      <section class="space-y-5 rounded-lg border bg-card p-4" aria-label="Score">
        <div class="space-y-1">
          <p class="text-lg font-medium [overflow-wrap:anywhere]">{scoreText(entity.score, entity.threshold)} {firedText(groups, entity.otherContributions)}</p>
          <p class="text-sm">{nextStep(entity, incidents.open.length)}</p>
          {#if entity.pointsElsewhere}
            <p class="text-sm text-muted-foreground">
              {n(entity.pointsElsewhere)} of these points are in open incidents about something else. They do not open another one.
            </p>
          {/if}
        </div>
        {#if entity.partial}
          <Notice
            tone="warning"
            compact
            title="Partial score"
            text="The database did not answer in time for all of this entity's detections, so only the newest 20,000 are counted here. The number is not exact, and only a critical detection opens an incident."
          />
        {/if}
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
          <p class="text-3xl font-semibold leading-none tabular-nums">{n(entity.score)}<span class="sr-only"> points</span></p>
          <ScoreBar class="min-w-0 flex-1 max-md:order-last max-md:basis-full" score={entity.score} threshold={entity.threshold} max={entity.score} />
          <p class="text-sm text-muted-foreground">{changeText(entity.score, entity.previousScore)}</p>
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

      {#key `${entity.projectId} ${entity.type} ${entity.value}`}
        {#if entity.incidents.length > 0 && !onlyOne}
          <EntityIncidents name={entity.value} open={incidents.open} closed={incidents.closed} cut={incidents.cut} />
        {/if}
        <EntityRules {entity} {groups} />
      {/key}

      <FoldSection id="about-score" title="About this score" note="A sum of signals, not a verdict">
        <div class="space-y-4 text-sm">
          <p>
            {entity.type === 'user'
              ? 'A sum of signals about an account. It says nothing about the person behind it: read the detections before drawing conclusions.'
              : 'A sum of signals about this entity, not a verdict. Read the detections before drawing conclusions.'}
          </p>
          <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5">
            <dt class="text-muted-foreground">Project</dt>
            <dd class="break-words">{projectName}</dd>
            <dt class="text-muted-foreground">Counting since</dt>
            <dd><Timestamp value={entity.countingFrom} precision="minute" /></dd>
            <dt class="text-muted-foreground">Opens an incident at</dt>
            <dd>{n(entity.threshold)} points{entity.threshold === 100 ? '' : ', set by its group instead of the usual 100'}</dd>
          </dl>
          <div class="space-y-1">
            <h3 class="font-medium">How points are counted</h3>
            <ul class="list-disc space-y-1 pl-5 text-muted-foreground">
              <li>Each detection brings points by severity: Info 1, Low 6, Medium 15, High 40, Critical 100.</li>
              <li>Points halve every 24 hours and are gone after 7 days.</li>
              <li>Repeats of a rule are counted over 7 days, and each one counts less than the one before.</li>
              <li>
                Different rules seeing different stages of an attack raise all points by 25% for each stage after the first,
                up to double. Info detections do not count for this.
              </li>
              <li>File changes reported by Wazuh below high count as one rule and add at most 50 points.</li>
              <li>A detection marked false positive on its incident counts nothing, and keeps its place among the repeats.</li>
            </ul>
          </div>
          {#if entity.resets.length > 0}
            <div class="space-y-1">
              <h3 class="font-medium">Resets</h3>
              <ul class="divide-y divide-border rounded-md border">
                {#each entity.resets as r (r.at)}
                  <li class="break-words px-3 py-2"><Timestamp value={r.at} precision="minute" />: {r.reason ?? 'No reason given'}</li>
                {/each}
              </ul>
            </div>
          {/if}
        </div>
      </FoldSection>
    </div>
  {/if}
</div>

{#snippet incidentButton()}
  <Button size="sm" class="max-md:h-11 max-md:flex-1" href="/dashboard/incidents/{newestOpen!.id}">
    {incidents.open.length === 1 ? 'Open its incident' : 'Open the newest incident'}
  </Button>
{/snippet}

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
