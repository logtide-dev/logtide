<script lang="ts">
  import { browser } from '$app/environment';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { detectorsAPI, type DetectorListItem, type TravelSummary, type VolumeSummary } from '$lib/api/detectors';
  import { projectsAPI } from '$lib/api/projects';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import StateBadge from '$lib/components/detectors/StateBadge.svelte';
  import { KIND_LABELS, STATE_TEXT } from '$lib/components/detectors/detector-text';
  import Plus from '@lucide/svelte/icons/plus';
  import Bell from '@lucide/svelte/icons/bell';

  let detectors = $state<DetectorListItem[]>([]);
  let projects = $state<Record<string, string>>({});
  let loading = $state(true);
  let error = $state('');

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived($currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin');

  const travel = (d: DetectorListItem) => d.summary as unknown as TravelSummary | null;
  const volume = (d: DetectorListItem) => d.summary as unknown as VolumeSummary | null;

  const waiting = $derived(
    detectors.filter((d) => d.type === 'impossible_travel' && (travel(d)?.proposedAddresses ?? 0) > 0),
  );

  const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

  function watches(d: DetectorListItem): string {
    if (d.type === 'log_volume') {
      const s = volume(d);
      if (!s) return '-';
      const parts = [count(s.services, 'service')];
      if (s.anomalous) parts.push(`${s.anomalous.toLocaleString('en-US')} out of line now`);
      if (s.learning) parts.push(`${s.learning.toLocaleString('en-US')} still learning`);
      if (s.held) parts.push('alerts held back');
      return parts.join(', ');
    }
    const project = d.projectId ? (projects[d.projectId] ?? 'one project') : 'all projects';
    return `Sign-ins in ${project}`;
  }

  let sequence = 0;
  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const list = await detectorsAPI.list(org.id);
      if (current !== sequence) return;
      detectors = list;
    } catch (e) {
      if (current !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load detectors';
    } finally {
      if (current === sequence) loading = false;
    }
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = Object.fromEntries(res.projects.map((p) => [p.id, p.name]))))
      .catch(() => (projects = {}));
  }

  $effect(() => {
    if (!browser || !$currentOrganization) return;
    $currentOrganization.id;
    load();
  });
</script>

<svelte:head>
  <title>Detectors - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="rules"
    description="Detectors notice what a rule cannot, because a rule looks at one log at a time. Each one starts in test and you promote it by hand."
  >
    {#snippet primary()}
      {#if canManage}
        <Button size="sm" class="max-md:h-11 max-md:flex-1" href="/dashboard/security/detectors/new">
          <Plus aria-hidden="true" />
          New detector
        </Button>
      {/if}
    {/snippet}
  </SecurityHeader>

  {#if loading && detectors.length === 0}
    <div class="space-y-3" aria-busy="true" aria-label="Loading detectors">
      {#each [1, 2, 3] as row (row)}<Skeleton class="h-14 w-full" />{/each}
    </div>
  {:else if error}
    <EmptyState variant="error" title="Could not load detectors" description={error}>
      {#snippet actions()}
        <Button variant="outline" onclick={load}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if detectors.length === 0}
    <EmptyState
      variant="setup"
      title="No detectors yet"
      description={canManage
        ? 'Nothing is switched on until you create one. Impossible travel watches sign-ins; log volume watches services that suddenly write much more, or nothing.'
        : 'Nothing is switched on. An owner or admin of the organization can create one.'}
    >
      {#snippet actions()}
        {#if canManage}
          <Button href="/dashboard/security/detectors/new">Create a detector</Button>
        {/if}
      {/snippet}
    </EmptyState>
  {:else}
    {#if waiting.length > 0}
      <section
        aria-label="Waiting for a decision"
        class="mb-4 space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm"
      >
        {#each waiting as d (d.id)}
          <p class="flex flex-wrap items-center justify-between gap-2">
            <span class="flex items-center gap-2">
              <Bell class="size-4 shrink-0" aria-hidden="true" />
              {count(travel(d)!.proposedAddresses, 'address', 'addresses')} of "{d.name}"
              {travel(d)!.proposedAddresses === 1 ? 'waits' : 'wait'} for a decision.
            </span>
            <a class="font-medium underline underline-offset-2" href="/dashboard/security/detectors/{d.id}#decisions">
              {canManage ? 'Decide' : 'See'}
            </a>
          </p>
        {/each}
      </section>
    {/if}

    <ul class="divide-y divide-border rounded-lg border border-border bg-card" aria-label="Detectors">
      {#each detectors as d (d.id)}
        <li class="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <div class="min-w-0 flex-1 basis-60">
            <div class="flex flex-wrap items-center gap-2">
              <a class="break-all font-medium hover:underline" href="/dashboard/security/detectors/{d.id}">{d.name}</a>
              <StateBadge state={d.state} />
            </div>
            <p class="text-sm text-muted-foreground">{KIND_LABELS[d.type]}. {STATE_TEXT[d.state].does}</p>
          </div>
          <p class="basis-52 text-sm">{watches(d)}</p>
          <p class="basis-44 text-sm text-muted-foreground">
            {#if d.lastFiredAt}
              Last fired <Timestamp value={d.lastFiredAt} relative />
            {:else}
              Has not fired yet
            {/if}
            {#if d.type === 'impossible_travel' && (travel(d)?.proposedPlaces ?? 0) > 0}
              <br />
              <a class="underline underline-offset-2" href="/dashboard/security/detectors/{d.id}#decisions">
                {count(travel(d)!.proposedPlaces, 'pair of places', 'pairs of places')} to look at
              </a>
            {/if}
          </p>
        </li>
      {/each}
    </ul>
    {#if !canManage}
      <p class="mt-3 text-sm text-muted-foreground">Only owners and admins can change detectors.</p>
    {/if}
  {/if}
</div>
