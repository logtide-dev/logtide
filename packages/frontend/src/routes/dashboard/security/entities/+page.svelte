<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { riskAPI, type EntitySummary, type EntityType, type RiskSettings } from '$lib/api/risk';
  import { projectsAPI } from '$lib/api/projects';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import Settings from '@lucide/svelte/icons/settings';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { SelectField } from '$lib/components/ui/select';
  import { TYPE_LABELS, changeText, entityHref, n } from '$lib/components/entities/entity-text';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import Minus from '@lucide/svelte/icons/minus';
  import Flag from '@lucide/svelte/icons/flag';

  const PAGE_SIZE = 50;

  let settings = $state<RiskSettings | null>(null);
  let entities = $state<EntitySummary[]>([]);
  let total = $state(0);
  let truncated = $state(false);
  let readFrom = $state<string | null>(null);
  let projects = $state<Array<{ id: string; name: string }>>([]);
  let loading = $state(true);
  let error = $state('');

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const type = $derived.by(() => {
    const raw = page.url.searchParams.get('type');
    return raw === 'ip' || raw === 'host' || raw === 'user' ? (raw as EntityType) : '';
  });
  const projectId = $derived(page.url.searchParams.get('project') ?? '');
  const search = $derived(page.url.searchParams.get('q') ?? '');
  const excludedToo = $derived(page.url.searchParams.get('excluded') === 'true');
  const pageNumber = $derived(Math.max(1, Number(page.url.searchParams.get('page')) || 1));
  const filtered = $derived(!!(type || projectId || search));
  const off = $derived(!!settings && !settings.entitiesEnabled && !settings.usersEnabled);

  let typed = $state(untrack(() => page.url.searchParams.get('q') ?? ''));

  function setParams(patch: Record<string, string>) {
    const params = new URLSearchParams(page.url.searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    const qs = params.toString();
    goto(qs ? `?${qs}` : page.url.pathname, { replaceState: true, keepFocus: true, noScroll: true });
  }

  let sequence = 0;
  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const nextSettings = await riskAPI.settings(org.id);
      const result = await riskAPI.entities({
        organizationId: org.id,
        type: type || undefined,
        projectId: projectId || undefined,
        search: search || undefined,
        includeExcluded: excludedToo,
        limit: PAGE_SIZE,
        offset: (pageNumber - 1) * PAGE_SIZE,
      });
      if (current !== sequence) return;
      settings = nextSettings;
      entities = result.entities;
      total = result.total;
      truncated = result.truncated;
      readFrom = result.readFrom ?? null;
    } catch (e) {
      if (current !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load entities';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  $effect(() => {
    if (!browser || !$currentOrganization) return;
    page.url.search;
    $currentOrganization.id;
    untrack(load);
  });

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });

  const projectName = (id: string | null) => (id ? (projects.find((p) => p.id === id)?.name ?? 'Unknown project') : 'No project');
  const typeOptions = $derived([
    { value: '', label: 'All types' },
    { value: 'ip', label: 'IP addresses' },
    { value: 'host', label: 'Hosts' },
    ...(settings?.usersEnabled && settings.canSeeUsers ? [{ value: 'user', label: 'Users' }] : []),
  ]);
</script>

<svelte:head>
  <title>Entities - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="entities"
    description="Addresses and hosts with the signals gathered about them lately. A score is a sum of detections, not a verdict."
    more={[{ label: 'Score settings', icon: Settings, href: '/dashboard/security/entities/settings' }]}
  />

  {#if error}
    <EmptyState variant="error" title="Could not load entities" description={error}>
      {#snippet actions()}
        <Button variant="outline" onclick={load}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if off}
    <EmptyState
      variant="setup"
      title="The risk score is off"
      description="When on, LogTide adds up the detections of each public address and host, and opens an incident when many weak signals gather. It counts only what arrives after you turn it on."
    >
      {#snippet actions()}
        <Button href="/dashboard/security/entities/settings">
          {settings?.canChangeEntities ? 'Turn it on' : 'See the settings'}
        </Button>
      {/snippet}
    </EmptyState>
  {:else}
    <div class="space-y-4">
      <form
        class="flex flex-wrap items-center gap-3"
        role="search"
        onsubmit={(e) => {
          e.preventDefault();
          setParams({ q: typed.trim(), page: '' });
        }}
      >
        <Input class="w-full md:w-64" aria-label="Search by address, host or user" placeholder="Search" bind:value={typed} />
        <Button type="submit" variant="outline">Search</Button>
        <SelectField aria-label="Type" class="h-10 w-auto max-md:w-full" value={type} onValueChange={(v) => setParams({ type: v, page: '' })} options={typeOptions} />
        <SelectField
          aria-label="Project"
          class="h-10 w-auto max-md:w-full"
          value={projectId}
          onValueChange={(v) => setParams({ project: v, page: '' })}
          options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
        />
        <span class="flex items-center gap-2">
          <Checkbox id="entities-excluded" checked={excludedToo} onCheckedChange={(v) => setParams({ excluded: v === true ? 'true' : '', page: '' })} />
          <Label for="entities-excluded">Show excluded</Label>
        </span>
      </form>

      {#if truncated}
        <p class="text-sm text-muted-foreground">
          There are too many detections to read them all. These scores come from the newest 100,000{#if readFrom}{' '}(since <Timestamp value={readFrom} precision="minute" />){/if}. Older ones are left out: entities seen only before then are not listed, and the scores of the others are not exact.
        </p>
      {/if}

      {#if loading && entities.length === 0}
        <div class="space-y-3" aria-busy="true" aria-label="Loading entities">
          {#each [1, 2, 3, 4] as row (row)}<Skeleton class="h-14 w-full" />{/each}
        </div>
      {:else if entities.length === 0}
        <EmptyState
          variant={filtered ? 'no-results' : 'no-data'}
          title={filtered ? 'Nothing matches these filters' : 'No entity has points'}
          description={filtered
            ? 'Try a different search or remove a filter'
            : 'No security detection with an address or a host has counted in the last 7 days.'}
        />
      {:else}
        <ul class="divide-y divide-border rounded-lg border border-border bg-card" aria-label="Entities, highest score first" aria-busy={loading}>
          {#each entities as e (`${e.projectId} ${e.type} ${e.value}`)}
            <li class="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 text-sm">
              <div class="min-w-0 flex-1 basis-56">
                <a class="break-all font-mono font-medium hover:underline" href={entityHref(e)}>{e.value}</a>
                <p class="text-muted-foreground">
                  {TYPE_LABELS[e.type]}, {projectName(e.projectId)}{#if e.excluded}. Excluded{/if}
                </p>
              </div>
              <div class="basis-40">
                <p>
                  <span class="text-lg font-semibold tabular-nums">{n(e.score)} {e.score === 1 ? 'point' : 'points'}</span>
                </p>
                <p class="text-muted-foreground">incident at {n(e.threshold)}</p>
                {#if e.score >= e.threshold}
                  <p class="flex items-center gap-1 text-destructive-text"><Flag class="size-3" aria-hidden="true" />At the incident line</p>
                {/if}
              </div>
              <p class="flex basis-44 items-center gap-1 text-muted-foreground">
                {#if e.score > e.previousScore}
                  <ArrowUp class="size-4" aria-hidden="true" />
                {:else if e.score < e.previousScore}
                  <ArrowDown class="size-4" aria-hidden="true" />
                {:else}
                  <Minus class="size-4" aria-hidden="true" />
                {/if}
                {changeText(e.score, e.previousScore)}
              </p>
              <p class="basis-48 text-muted-foreground">
                {n(e.detections)} {e.detections === 1 ? 'detection' : 'detections'}, last
                <Timestamp value={e.lastDetectionAt} relative />
                {#if e.incidentId}<br /><a class="underline" href="/dashboard/incidents/{e.incidentId}">Open incident</a>{/if}
              </p>
            </li>
          {/each}
        </ul>
        <Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => setParams({ page: p > 1 ? String(p) : '' })} />
      {/if}
    </div>
  {/if}
</div>
