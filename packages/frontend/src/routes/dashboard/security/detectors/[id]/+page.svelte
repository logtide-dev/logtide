<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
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
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import type { MoreAction } from '$lib/components/app/more-actions';
  import Bell from '@lucide/svelte/icons/bell';
  import { testSentence } from '$lib/components/detectors/test-text';
  import { KIND_LABELS, KIND_TEXT, STATE_TEXT, productionActions } from '$lib/components/detectors/detector-text';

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

  let waiting = $state(0);

  // What is not the next step of the path goes into the menu of the page.
  const more = $derived.by<MoreAction[]>(() => {
    if (!canManage || !detector) return [];
    return [
      ...(detector.state === 'production' ? [{ label: 'Back to Test', disabled: saving, onSelect: backToTest }] : []),
      ...(live ? [{ label: 'Switch off', disabled: saving, onSelect: switchOff }] : []),
      { label: 'Delete detector', destructive: true, onSelect: () => (deleteOpen = true) },
    ];
  });
  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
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
      section="detectors"
      title={detector.name}
      breadcrumbs={[{ label: 'Detectors', href: '/dashboard/security/detectors' }, { label: detector.name }]}
      primary={canManage && detector.state !== 'production' ? asSnippet(next) : undefined}
      {more}
    >
      {#snippet meta()}
        <StateBadge state={detector!.state} />
        <span class="text-sm text-muted-foreground">{KIND_LABELS[detector!.type]}</span>
      {/snippet}
    </SecurityHeader>

    <div class="space-y-4">
      <section class="space-y-3 rounded-lg border bg-card p-4 text-sm" aria-label="State">
        <ol class="flex flex-wrap items-center gap-x-2 gap-y-1" aria-label="From draft to production">
          {#each PATH as step, i (step)}
            <li
              aria-current={detector.state === step ? 'step' : undefined}
              class="flex items-center gap-2 {detector.state === step ? 'font-semibold' : 'text-muted-foreground'}"
            >
              {#if i > 0}<span class="h-px w-6 bg-border" aria-hidden="true"></span>{/if}
              <span
                class="inline-flex size-5 items-center justify-center rounded-full border text-xs {detector.state === step ? 'border-primary bg-primary text-primary-foreground' : ''}"
                aria-hidden="true">{i + 1}</span>
              {STATE_TEXT[step].label}
            </li>
          {/each}
        </ol>
        <p>
          {STATE_TEXT[detector.state].does}
          {#if detector.state === 'production'}{productionActions(detector)}{/if}
        </p>
        <p>{KIND_TEXT[detector.type].sees}</p>
        <p class="text-muted-foreground">
          {#if detector.lastFiredAt}
            Last fired <Timestamp value={detector.lastFiredAt} relative />.
          {:else}
            Has not fired yet.
          {/if}
          {#if live && lastPassAt}
            Last checked <Timestamp value={lastPassAt} relative />.
          {/if}
          {#if !canManage}Only owners and admins can change detectors.{/if}
        </p>
        {#if canManage && !live && !tried}
          <p class="text-muted-foreground">To start it in Test, first try the settings below on the past.</p>
        {/if}
        {#if waiting > 0}
          <p class="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-warning/50 bg-warning/10 px-3 py-2">
            <Bell class="size-4 shrink-0" aria-hidden="true" />
            {waiting.toLocaleString('en-US')} {waiting === 1 ? 'address waits' : 'addresses wait'} for a decision.
            <a class="font-medium underline underline-offset-2" href="#decisions">{canManage ? 'Decide' : 'See'}</a>
          </p>
        {/if}
      </section>

      {#if !travel}
        {#key revision}
          <VolumeStatus organizationId={$currentOrganization.id} {detector} bind:lastPassAt />
        {/key}
      {/if}

      {#if detector.state !== 'draft'}
        {#key `${detector.id} ${revision}`}
          <TestResults
            organizationId={$currentOrganization.id}
            detectorId={detector.id}
            summary={testSummary}
            opensIncident={wouldOpen}
            test={detector.state === 'test'}
          />
        {/key}
      {/if}

      {#if travel}
        <DecisionsPanel organizationId={$currentOrganization.id} detectorId={detector.id} {canManage} bind:waiting />
      {/if}

      {#key detector.id}
        <DetectorExceptions organizationId={$currentOrganization.id} {detector} {canManage} />
      {/key}

      {#if canManage}
        <ListPanel label="Settings" heading={asSnippet(settingsTitle)}>
          <div class="space-y-4 p-1">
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
          </div>
          {#snippet footer()}
            <div class="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" class="max-md:h-11 max-md:w-full" disabled={!config || !name.trim() || (live && !tried) || saving} onclick={save}>
                Save settings
              </Button>
              {#if live && !tried}
                <span class="text-sm text-muted-foreground">Try the changed settings on the past before saving.</span>
              {/if}
            </div>
          {/snippet}
        </ListPanel>
      {/if}

      <ListPanel label="What it sees and what it cannot" heading={asSnippet(limitsTitle)}>
        <KindLimits type={detector.type} organizationId={$currentOrganization.id} />
      </ListPanel>
    </div>
  {/if}
</div>

{#snippet next()}
  {#if live}
    <Button size="sm" class="max-md:h-11 max-md:flex-1" disabled={saving} onclick={promote}>Move to Production</Button>
  {:else}
    <Button size="sm" class="max-md:h-11 max-md:flex-1" disabled={!config || !tried || !name.trim() || saving} onclick={startTest}>Start in Test</Button>
  {/if}
{/snippet}
{#snippet settingsTitle()}<h2 class="font-medium">Settings</h2>{/snippet}
{#snippet limitsTitle()}<h2 class="font-medium">What it sees and what it cannot</h2>{/snippet}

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
