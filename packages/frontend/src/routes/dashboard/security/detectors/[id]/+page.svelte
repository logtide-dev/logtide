<script lang="ts">
  import { untrack, type Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { SigmaRuleTestSummary } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { detectorsAPI, type Detector, type DetectorInput, type VolumeStatus as Status } from '$lib/api/detectors';
  import { projectsAPI } from '$lib/api/projects';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import FoldSection from '$lib/components/app/FoldSection.svelte';
  import Notice from '$lib/components/app/Notice.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import { Button } from '$lib/components/ui/button';
  import StateBadge from '$lib/components/detectors/StateBadge.svelte';
  import KindLimits from '$lib/components/detectors/KindLimits.svelte';
  import DecisionsWaiting from '$lib/components/detectors/DecisionsWaiting.svelte';
  import DecisionsRecord from '$lib/components/detectors/DecisionsRecord.svelte';
  import DetectorSummary from '$lib/components/detectors/DetectorSummary.svelte';
  import DetectorBehaviour from '$lib/components/detectors/DetectorBehaviour.svelte';
  import DetectorEditSheet from '$lib/components/detectors/DetectorEditSheet.svelte';
  import VolumeNotices from '$lib/components/detectors/VolumeNotices.svelte';
  import VolumeStatus from '$lib/components/detectors/VolumeStatus.svelte';
  import RuleDetections from '$lib/components/siem/rules/RuleDetections.svelte';
  import type { MoreAction } from '$lib/components/app/more-actions';
  import CirclePlus from '@lucide/svelte/icons/circle-plus';
  import { Decisions } from '$lib/components/detectors/decisions.svelte';
  import { checkProblem, isChecking } from '$lib/components/detectors/check-health';
  import { testSentence } from '$lib/components/detectors/test-text';
  import { KIND_LABELS, STATE_TEXT, productionActions } from '$lib/components/detectors/detector-text';

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived($currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin');
  const id = $derived(page.params.id as string);

  let detector = $state.raw<Detector | null>(null);
  let projects = $state.raw<Array<{ id: string; name: string }>>([]);
  let error = $state('');
  let saving = $state(false);
  let editing = $state(false);
  let excepting = $state(false);

  const travel = $derived(detector?.type === 'impossible_travel');
  /** Test or production: it is at work, so changes apply at once. */
  const live = $derived(!!detector && isChecking(detector.state));

  /** What it asks a person. Travel detectors only. */
  let decisions = $state.raw<Decisions | null>(null);
  /** What it did while in test: undefined while it is read, null when it cannot be. */
  let testSummary = $state.raw<SigmaRuleTestSummary | null | undefined>(undefined);
  /** Volume detectors only: how the watched services are, and when that was read. */
  let volume = $state.raw<{ status: Status; readAt: number } | null>(null);
  let volumeError = $state('');
  const problem = $derived(
    volume && live ? checkProblem(volume.status, detector!.updatedAt, volume.readAt) : null,
  );

  let sequence = 0;

  async function loadVolume(orgId: string, detectorId: string, current = sequence) {
    volumeError = '';
    try {
      const status = await detectorsAPI.volumeStatus(orgId, detectorId);
      if (current === sequence) volume = { status, readAt: Date.now() };
    } catch (e) {
      if (current === sequence) volumeError = e instanceof Error ? e.message : 'Could not load the services';
    }
  }

  function loadTest(orgId: string, next: Detector, current: number) {
    testSummary = undefined;
    if (next.state !== 'test') return;
    detectorsAPI
      .testSummary(orgId, next.id)
      .then((summary) => {
        if (current === sequence) testSummary = summary;
      })
      .catch(() => {
        if (current === sequence) testSummary = null;
      });
  }

  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    const current = ++sequence;
    error = '';
    detector = null;
    volume = null;
    decisions = null;
    try {
      const next = await detectorsAPI.get(org.id, id);
      // What goes on top of the page comes with it: nothing may push the rest down later.
      const asked = next.type === 'impossible_travel' ? new Decisions(org.id, next.id) : null;
      await (asked ? asked.load() : loadVolume(org.id, next.id, current));
      if (current !== sequence) return;
      decisions = asked;
      detector = next;
      loadTest(org.id, next, current);
    } catch (e) {
      if (current === sequence) error = e instanceof Error ? e.message : 'Could not load the detector';
    }
  }

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    id;
    untrack(() => {
      editing = excepting = false;
      load();
      projectsAPI
        .getProjects(org.id)
        .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
        .catch(() => (projects = []));
    });
  });

  async function patch(change: Parameters<typeof detectorsAPI.update>[2], message: string) {
    const org = $currentOrganization;
    if (!org || !detector) return;
    saving = true;
    try {
      const next = await detectorsAPI.update(org.id, detector.id, change);
      const current = ++sequence;
      detector = next;
      editing = false;
      toastStore.success(message);
      loadTest(org.id, next, current);
      if (next.type === 'log_volume') void loadVolume(org.id, next.id, current);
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

  const startTest = (input: DetectorInput) =>
    ask(
      'Start in Test',
      `The settings are saved. ${STATE_TEXT.test.does}`,
      'Start in Test',
      () => patch({ ...input, state: 'test' }, 'Detector is in Test'),
    );
  const promote = () =>
    ask(
      'Move to Production',
      `${testSummary ? `${testSentence(testSummary, travel && detector!.opensIncident)} ` : ''}From now on it acts on what it finds. ${productionActions(detector!)} It uses the saved settings.`,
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

  function save(input: DetectorInput) {
    const run = () => patch(input, 'Settings saved');
    if (!live) return run().catch(() => {});
    ask(
      'Save settings',
      detector!.state === 'production'
        ? `The detector is in Production: the change applies at once. ${productionActions({ ...input, type: detector!.type })}`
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

  const EXCEPT: MoreAction = { label: 'Add exception', icon: CirclePlus, onSelect: () => (excepting = true) };
  // What is not the next step of the path goes into the menu of the page.
  const more = $derived.by<MoreAction[]>(() => {
    if (!canManage || !detector) return [];
    return [
      ...(detector.state === 'production' ? [{ label: 'Back to Test', disabled: saving, onSelect: backToTest }] : [EXCEPT]),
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
    <PageSkeleton label="Loading..." rows={4} rowClass="h-40" />
  {:else}
    <SecurityHeader
      section="detectors"
      title={detector.name}
      breadcrumbs={[{ label: 'Detectors', href: '/dashboard/security/detectors' }, { label: detector.name }]}
      primary={canManage ? asSnippet(next) : undefined}
      {more}
    >
      {#snippet meta()}
        <SeverityBadge kind="severity" value={detector!.severity} />
        <StateBadge state={detector!.state} />
        <span class="text-sm text-muted-foreground">{KIND_LABELS[detector!.type]}</span>
      {/snippet}
    </SecurityHeader>

    {#if decisions}<DecisionsWaiting {decisions} {canManage} />{/if}
    {#if volume}<VolumeNotices status={volume.status} {problem} />{/if}

    <div class="space-y-4">
      <DetectorSummary {detector} summary={testSummary} lastPassAt={volume?.status.lastPassAt} stale={problem !== null} />

      {#if volume}
        <VolumeStatus status={volume.status} stale={problem !== null} />
      {:else if volumeError}
        <Notice compact tone="danger" title="Could not load the services" text={volumeError}>
          {#snippet actions()}
            <Button size="sm" variant="outline" class="max-md:h-11" onclick={() => loadVolume($currentOrganization!.id, detector!.id)}>Retry</Button>
          {/snippet}
        </Notice>
      {/if}

      {#if detector.state !== 'draft'}
        <RuleDetections
          organizationId={$currentOrganization.id}
          ruleId={detector.id}
          {canManage}
          inTest={detector.state === 'test'}
          offerTest={false}
          days={30}
        />
      {/if}

      <DetectorBehaviour
        organizationId={$currentOrganization.id}
        {detector}
        {projects}
        {canManage}
        bind:adding={excepting}
        onEdit={() => (editing = true)}
      />

      {#if decisions}<DecisionsRecord {decisions} {canManage} />{/if}

      <FoldSection id="detector-limits" title="What it can and cannot notice" note="And the logs it needs">
        <KindLimits
          type={detector.type}
          organizationId={$currentOrganization.id}
          minDistanceKm={(detector.config as { minDistanceKm?: number }).minDistanceKm}
        />
      </FoldSection>
    </div>

    {#if canManage}
      <DetectorEditSheet
        bind:open={editing}
        organizationId={$currentOrganization.id}
        {detector}
        {projects}
        {saving}
        onSave={save}
        onStart={startTest}
      />
    {/if}
  {/if}
</div>

{#snippet next()}
  {#if detector?.state === 'production'}
    <Button size="sm" class="h-9 max-md:h-11 max-md:flex-1" onclick={EXCEPT.onSelect} {@attach shortcutKey(PAGE_KEYS.create, 'Add exception')}>{EXCEPT.label}</Button>
  {:else if live}
    <Button size="sm" class="h-9 max-md:h-11 max-md:flex-1" disabled={saving} onclick={promote}>Move to Production</Button>
  {:else}
    <!-- Its settings are tried on the past first: the panel has both steps. -->
    <Button size="sm" class="h-9 max-md:h-11 max-md:flex-1" disabled={saving} onclick={() => (editing = true)}>Start in Test</Button>
  {/if}
{/snippet}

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
