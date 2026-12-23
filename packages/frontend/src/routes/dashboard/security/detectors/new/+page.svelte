<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { Severity } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { detectorsAPI, type DetectorType, type TravelConfig, type VolumeConfig } from '$lib/api/detectors';
  import { projectsAPI } from '$lib/api/projects';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Notice from '$lib/components/app/Notice.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import TravelForm from '$lib/components/detectors/TravelForm.svelte';
  import VolumeForm from '$lib/components/detectors/VolumeForm.svelte';
  import ActionFields from '$lib/components/detectors/ActionFields.svelte';
  import KindLimits from '$lib/components/detectors/KindLimits.svelte';
  import Plane from '@lucide/svelte/icons/plane';
  import ChartColumn from '@lucide/svelte/icons/chart-column';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import { KIND_LABELS, KIND_TEXT, MAX_DETECTORS, STATE_TEXT } from '$lib/components/detectors/detector-text';

  const STEP = 'rounded-lg border bg-card p-4';
  const ICONS = { impossible_travel: Plane, log_volume: ChartColumn };
  const TYPES: DetectorType[] = ['impossible_travel', 'log_volume'];

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived($currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin');

  const asked = page.url.searchParams.get('type') as DetectorType | null;
  let type = $state<DetectorType | ''>(asked && TYPES.includes(asked) ? asked : '');
  let name = $state('');
  let projectId = $state('');
  let projects = $state<Array<{ id: string; name: string }>>([]);
  let travelConfig = $state<TravelConfig | null>(null);
  let volumeConfig = $state<VolumeConfig | null>(null);
  let travelTried = $state(false);
  let volumeTried = $state(false);
  let severity = $state<Severity>('high');
  let opensIncident = $state(true);
  let channelIds = $state<string[]>([]);
  let saving = $state(false);
  let error = $state('');
  let full = $state(false);

  const config = $derived(type === 'impossible_travel' ? travelConfig : type === 'log_volume' ? volumeConfig : null);
  const tried = $derived(type === 'impossible_travel' ? travelTried : volumeTried);
  const ready = $derived(!!config && name.trim() !== '');

  function choose(next: DetectorType) {
    type = next;
    severity = next === 'impossible_travel' ? 'high' : 'medium';
    opensIncident = next === 'impossible_travel';
    if (!name.trim() || TYPES.some((t) => KIND_LABELS[t] === name)) name = KIND_LABELS[next];
  }
  untrack(() => {
    if (type) choose(type);
  });

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
    // Said before the form is filled in; if unknown, the server still refuses.
    detectorsAPI
      .list(org.id)
      .then((list) => (full = list.length >= MAX_DETECTORS))
      .catch(() => (full = false));
  });

  async function save(state: 'draft' | 'test') {
    const org = $currentOrganization;
    if (!org || !type || !config || !name.trim()) return;
    saving = true;
    error = '';
    try {
      const detector = await detectorsAPI.create(
        org.id,
        type,
        {
          name: name.trim(),
          projectId: type === 'impossible_travel' ? projectId || null : null,
          severity,
          opensIncident: type === 'impossible_travel' && opensIncident,
          channelIds,
          config,
        },
        state,
      );
      toastStore.success(state === 'test' ? 'Detector is in Test. Nothing will be sent yet.' : 'Draft saved');
      goto(`/dashboard/security/detectors/${detector.id}`);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save the detector';
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head>
  <title>New detector - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="detectors"
    title="New detector"
    description="Choose what it should notice, try it on your past logs, then let it run in test."
    breadcrumbs={[{ label: 'Detectors', href: '/dashboard/security/detectors' }, { label: 'New detector' }]}
  />

  {#if !$currentOrganization}
    <p role="status" class="text-sm text-muted-foreground">Loading...</p>
  {:else if !canManage}
    <EmptyState
      variant="error"
      title="You cannot create detectors"
      description="Only owners and admins of the organization can."
    >
      {#snippet actions()}
        <Button variant="outline" href="/dashboard/security/detectors">See the detectors</Button>
      {/snippet}
    </EmptyState>
  {:else}
    {#if full}
      <Notice
        tone="warning"
        compact
        class="mb-4"
        text="This organization has {MAX_DETECTORS} detectors, the most it can have. Delete one to create another."
      />
    {/if}
    <form class="space-y-4" onsubmit={(e) => e.preventDefault()}>
      <fieldset class={STEP}>
        <legend class="float-left mb-3 w-full text-base font-semibold">1. What should be noticed</legend>
        <div class="clear-both grid gap-3 md:grid-cols-2">
          {#each TYPES as kind (kind)}
            {@const Icon = ICONS[kind]}
            <label
              class="relative flex cursor-pointer gap-3 rounded-md border p-4 focus-within:ring-2 focus-within:ring-ring {type === kind
                ? 'border-primary bg-primary/5'
                : 'hover:bg-muted/50'}"
            >
              <input type="radio" class="sr-only" name="kind" value={kind} checked={type === kind} onchange={() => choose(kind)} />
              <Icon class="mt-0.5 size-5 shrink-0 {type === kind ? 'text-primary-text' : 'text-muted-foreground'}" aria-hidden="true" />
              <span class="min-w-0 flex-1 space-y-1.5 text-sm">
                <span class="block font-medium">{KIND_LABELS[kind]}</span>
                <span class="block">{KIND_TEXT[kind].sees}</span>
                <span class="block text-muted-foreground">For example: {KIND_TEXT[kind].example}</span>
              </span>
              <CircleCheck class="size-5 shrink-0 text-primary-text {type === kind ? '' : 'invisible'}" aria-hidden="true" />
            </label>
          {/each}
        </div>
        {#if type}
          <div class="mt-3"><KindLimits {type} organizationId={$currentOrganization.id} minDistanceKm={travelConfig?.minDistanceKm} /></div>
        {/if}
      </fieldset>

      {#if type}
        <section class="{STEP} space-y-4">
          <h2 class="text-base font-semibold">2. Where to look, and try it on the past</h2>
          <label class="block space-y-1 text-sm md:w-80">
            <span>Name of the detector</span>
            <Input bind:value={name} maxlength={200} />
          </label>
          {#if type === 'impossible_travel'}
            <TravelForm
              organizationId={$currentOrganization.id}
              {projects}
              bind:projectId
              bind:config={travelConfig}
              bind:tried={travelTried}
            />
          {:else}
            <VolumeForm organizationId={$currentOrganization.id} bind:config={volumeConfig} bind:tried={volumeTried} />
          {/if}
        </section>

        <section class="{STEP} space-y-4">
          <h2 class="text-base font-semibold">3. What happens when it finds something</h2>
          <ActionFields {type} bind:severity bind:opensIncident bind:channelIds />
        </section>

        <section class="{STEP} space-y-3">
          <h2 class="text-base font-semibold">4. Start in Test</h2>
          <p class="text-sm">{STATE_TEXT.test.does} You move it to Production from its page when you are satisfied.</p>
          {#if error}
            <p role="alert" class="text-sm text-destructive-text">{error}</p>
          {/if}
          <div class="flex flex-wrap items-center gap-2">
            <Button type="button" class="max-md:h-11 max-md:w-full" disabled={full || !ready || !tried || saving} onclick={() => save('test')}>Start in Test</Button>
            <Button type="button" class="max-md:h-11 max-md:w-full" variant="outline" disabled={full || !ready || saving} onclick={() => save('draft')}>
              Save as draft
            </Button>
            <Button variant="ghost" class="max-md:h-11 max-md:w-full" href="/dashboard/security/detectors">Cancel</Button>
          </div>
          {#if !ready}
            <p class="text-sm text-muted-foreground">Fill in the name and what to look at first.</p>
          {:else if !tried}
            <p class="text-sm text-muted-foreground">Try these settings on the past before starting.</p>
          {/if}
        </section>
      {/if}
    </form>
  {/if}
</div>
