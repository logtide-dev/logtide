<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { Severity, SigmaRuleTestSummary } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import {
    detectorsAPI,
    type Detector,
    type DetectorState,
    type TravelConfig,
    type VolumeConfig,
  } from '$lib/api/detectors';
  import { projectsAPI } from '$lib/api/projects';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import StateBadge from '$lib/components/detectors/StateBadge.svelte';
  import KindLimits from '$lib/components/detectors/KindLimits.svelte';
  import TravelForm from '$lib/components/detectors/TravelForm.svelte';
  import VolumeForm from '$lib/components/detectors/VolumeForm.svelte';
  import ActionFields from '$lib/components/detectors/ActionFields.svelte';
  import DecisionsPanel from '$lib/components/detectors/DecisionsPanel.svelte';
  import VolumeStatus from '$lib/components/detectors/VolumeStatus.svelte';
  import DetectorExceptions from '$lib/components/detectors/DetectorExceptions.svelte';
  import TestResults from '$lib/components/detectors/TestResults.svelte';
  import { testSentence } from '$lib/components/detectors/test-text';
  import { KIND_LABELS, STATE_TEXT, productionActions } from '$lib/components/detectors/detector-text';

  const PATH: DetectorState[] = ['draft', 'test', 'production'];

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived($currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin');
  const id = $derived(page.params.id as string);

  let detector = $state<Detector | null>(null);
  let projects = $state<Array<{ id: string; name: string }>>([]);
  let error = $state('');
  let saving = $state(false);
  /** Grows after each save, so that the forms start again from what is stored. */
  let revision = $state(0);

  let name = $state('');
  let projectId = $state('');
  let severity = $state<Severity>('medium');
  let opensIncident = $state(false);
  let channelIds = $state<string[]>([]);
  let travelConfig = $state<TravelConfig | null>(null);
  let volumeConfig = $state<VolumeConfig | null>(null);
  let travelTried = $state(false);
  let volumeTried = $state(false);

  const travel = $derived(detector?.type === 'impossible_travel');
  const config = $derived(travel ? travelConfig : volumeConfig);
  const tried = $derived(travel ? travelTried : volumeTried);
  /** Test or production: it is at work, so changes apply at once. */
  const live = $derived(detector?.state === 'test' || detector?.state === 'production');

  function adopt(next: Detector) {
    detector = next;
    name = next.name;
    projectId = next.projectId ?? '';
    severity = next.severity;
    opensIncident = next.opensIncident;
    channelIds = [...next.channelIds];
    travelConfig = null;
    volumeConfig = null;
    travelTried = false;
    volumeTried = false;
    revision++;
    testSummary = null;
    lastPassAt = null;
    if (next.state !== 'test') return;
    const org = $currentOrganization;
    if (!org) return;
    detectorsAPI
      .testSummary(org.id, next.id)
      .then((summary) => {
        if (detector?.id === next.id) testSummary = summary;
      })
      .catch(() => (testSummary = null));
  }

  /** What it did while in test; null when not in test or not readable. */
  let testSummary = $state<SigmaRuleTestSummary | null>(null);
  /** Volume detectors only: when the background job last judged this one. */
  let lastPassAt = $state<string | null>(null);
  /** Volume detectors never open incidents. */
  const wouldOpen = $derived(!!detector && detector.type === 'impossible_travel' && detector.opensIncident);

  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    error = '';
    try {
      adopt(await detectorsAPI.get(org.id, id));
    } catch (e) {
      detector = null;
      error = e instanceof Error ? e.message : 'Could not load the detector';
    }
  }

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    id;
    untrack(() => {
      load();
      projectsAPI
        .getProjects(org.id)
        .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
        .catch(() => (projects = []));
    });
  });

  const settings = () => ({
    name: name.trim(),
    projectId: travel ? projectId || null : null,
    severity,
    opensIncident: travel && opensIncident,
    channelIds,
    config: config!,
  });

  async function patch(change: Parameters<typeof detectorsAPI.update>[2], message: string) {
    const org = $currentOrganization;
    if (!org || !detector) return;
    saving = true;
    try {
      adopt(await detectorsAPI.update(org.id, detector.id, change));
      toastStore.success(message);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not save');
      throw e;
    } finally {
      saving = false;
    }
  }

  // Every change of state says what it will do before doing it.
  let dialog = $state<{ title: string; description: string; label: string; run: () => Promise<unknown> } | null>(null);
  let dialogOpen = $state(false);
  function ask(title: string, description: string, label: string, run: () => Promise<unknown>) {
    dialog = { title, description, label, run };
    dialogOpen = true;
  }

  const startTest = () =>
    ask(
      'Start in Test',
      `The settings on this page are saved. ${STATE_TEXT.test.does}`,
      'Start in Test',
      () => patch({ ...settings(), state: 'test' }, 'Detector is in Test'),
    );
  const promote = () =>
    ask(
      'Move to Production',
      `${testSummary ? `${testSentence(testSummary, wouldOpen)} ` : ''}From now on it acts on what it finds. ${productionActions(detector!)} It uses the saved settings.`,
      'Move to Production',
      () => patch({ state: 'production' }, 'Detector is in Production'),
    );
  const backToTest = () =>
    ask('Back to Test', `${STATE_TEXT.test.does}`, 'Back to Test', () => patch({ state: 'test' }, 'Detector is in Test'));
  const switchOff = () =>
    ask(
      'Switch off',
      'It stops looking. Past detections and incidents stay. To use it again it goes through Test.',
      'Switch off',
      () => patch({ state: 'off' }, 'Detector switched off'),
    );

  function save() {
    const run = () => patch(settings(), 'Settings saved');
    if (!live) return run().catch(() => {});
    ask(
      'Save settings',
      detector!.state === 'production'
        ? `The detector is in Production: the change applies at once. ${productionActions({ type: detector!.type, opensIncident, channelIds })}`
        : 'The detector is in Test: the change applies at once, and nothing is sent.',
      'Save settings',
      run,
    );
  }

  let deleteOpen = $state(false);
  async function remove() {
    const org = $currentOrganization;
    if (!org || !detector) return;
    try {
      await detectorsAPI.remove(org.id, detector.id);
      toastStore.success('Detector deleted');
      goto('/dashboard/security/detectors');
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not delete the detector');
      throw e;
    }
  }
</script>

<svelte:head>
  <title>{detector?.name ?? 'Detector'} - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  {#if error}
    <EmptyState variant="error" title="Could not load the detector" description={error}>
      {#snippet actions()}
        <Button variant="outline" onclick={load}>Retry</Button>
        <Button variant="ghost" href="/dashboard/security/detectors">All detectors</Button>
      {/snippet}
    </EmptyState>
  {:else if !detector || !$currentOrganization}
    <PageSkeleton label="Loading..." rows={4} rowClass="h-48" />
  {:else}
    <SecurityHeader
      section="rules"
      title={detector.name}
      breadcrumbs={[{ label: 'Detectors', href: '/dashboard/security/detectors' }, { label: detector.name }]}
    >
      {#snippet meta()}
        <StateBadge state={detector!.state} />
        <span class="text-sm text-muted-foreground">{KIND_LABELS[detector!.type]}</span>
      {/snippet}
    </SecurityHeader>

    <div class="space-y-8">
      <section class="space-y-3 rounded-md border border-border bg-card p-4" aria-label="State">
        <ol class="flex flex-wrap gap-2 text-sm">
          {#each PATH as step, i (step)}
            <li
              aria-current={detector.state === step ? 'step' : undefined}
              class="rounded-md border px-3 py-1 {detector.state === step ? 'border-primary font-semibold' : 'border-border text-muted-foreground'}"
            >
              {i + 1}. {STATE_TEXT[step].label}
            </li>
          {/each}
        </ol>
        <p class="text-sm">
          {STATE_TEXT[detector.state].does}
          {#if detector.state === 'production'}{productionActions(detector)}{/if}
        </p>
        <p class="text-sm text-muted-foreground">
          {#if detector.lastFiredAt}
            Last fired <Timestamp value={detector.lastFiredAt} relative />.
          {:else}
            Has not fired yet.
          {/if}
          {#if live && lastPassAt}
            Last checked <Timestamp value={lastPassAt} relative />.
          {/if}
        </p>
        {#if canManage}
          <div class="flex flex-wrap items-center gap-2">
            {#if !live}
              <Button disabled={!config || !tried || !name.trim() || saving} onclick={startTest}>Start in Test</Button>
              {#if !tried}<span class="text-sm text-muted-foreground">First try the settings below on the past.</span>{/if}
            {:else if detector.state === 'test'}
              <Button disabled={saving} onclick={promote}>Move to Production</Button>
              <Button variant="outline" disabled={saving} onclick={switchOff}>Switch off</Button>
            {:else}
              <Button variant="outline" disabled={saving} onclick={backToTest}>Back to Test</Button>
              <Button variant="outline" disabled={saving} onclick={switchOff}>Switch off</Button>
            {/if}
          </div>
        {:else}
          <p class="text-sm text-muted-foreground">Only owners and admins can change detectors.</p>
        {/if}
      </section>

      {#if detector.state === 'test'}
        {#key `${detector.id} ${revision}`}
          <TestResults
            organizationId={$currentOrganization.id}
            detectorId={detector.id}
            summary={testSummary}
            opensIncident={wouldOpen}
          />
        {/key}
      {/if}

      {#if travel}
        <DecisionsPanel organizationId={$currentOrganization.id} detectorId={detector.id} {canManage} />
      {:else}
        {#key revision}
          <VolumeStatus organizationId={$currentOrganization.id} {detector} bind:lastPassAt />
        {/key}
      {/if}

      {#key detector.id}
        <DetectorExceptions organizationId={$currentOrganization.id} {detector} {canManage} />
      {/key}

      <section class="space-y-3">
        <h2 class="text-lg font-semibold">What it sees and what it cannot</h2>
        <KindLimits type={detector.type} organizationId={$currentOrganization.id} />
      </section>

      {#if canManage}
        <section class="space-y-4" aria-label="Settings">
          <h2 class="text-lg font-semibold">Settings</h2>
          <label class="block space-y-1 text-sm md:w-80">
            <span>Name of the detector</span>
            <Input bind:value={name} maxlength={200} />
          </label>
          {#key revision}
            {#if travel}
              <TravelForm
                organizationId={$currentOrganization.id}
                {projects}
                initial={detector.config as unknown as TravelConfig}
                trusted={live}
                bind:projectId
                bind:config={travelConfig}
                bind:tried={travelTried}
              />
            {:else}
              <VolumeForm
                organizationId={$currentOrganization.id}
                initial={detector.config as unknown as VolumeConfig}
                trusted={live}
                bind:config={volumeConfig}
                bind:tried={volumeTried}
              />
            {/if}
          {/key}
          <ActionFields type={detector.type} bind:severity bind:opensIncident bind:channelIds />
          <div class="flex flex-wrap items-center gap-2">
            <Button variant="outline" disabled={!config || !name.trim() || (live && !tried) || saving} onclick={save}>
              Save settings
            </Button>
            {#if live && !tried}
              <span class="text-sm text-muted-foreground">Try the changed settings on the past before saving.</span>
            {/if}
          </div>
        </section>
        <section class="space-y-2 border-t border-border pt-4">
          <Button variant="ghost" onclick={() => (deleteOpen = true)}>Delete detector</Button>
        </section>
      {/if}
    </div>
  {/if}
</div>

<ConfirmDialog
  bind:open={dialogOpen}
  title={dialog?.title ?? ''}
  description={dialog?.description}
  confirmLabel={dialog?.label ?? 'Confirm'}
  destructive={false}
  onConfirm={async () => {
    await dialog?.run();
  }}
/>
<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete detector"
  description="Deletes the detector and what it remembers: stored sign-ins, decisions about addresses and places, or the learned counts. Past detections and incidents stay. It cannot be undone."
  confirmLabel="Delete detector"
  onConfirm={remove}
/>
