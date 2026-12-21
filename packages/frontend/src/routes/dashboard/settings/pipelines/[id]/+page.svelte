<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { authStore } from '$lib/stores/auth';
  import { organizationStore } from '$lib/stores/organization';
  import { toastStore } from '$lib/stores/toast';
  import { pipelineStore } from '$lib/stores/log-pipeline';
  import type { PipelineFailures as Failures, PipelineStep } from '$lib/api/log-pipeline';
  import { projectsAPI } from '$lib/api/projects';
  import { guardUnsavedChanges } from '$lib/utils/unsaved-changes';
  import UnsavedChangesDialog from '$lib/components/app/UnsavedChangesDialog.svelte';
  import LoadError from '$lib/components/pipelines/LoadError.svelte';
  import PipelineNotes from '$lib/components/pipelines/PipelineNotes.svelte';
  import PipelineFailures from '$lib/components/pipelines/PipelineFailures.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import ReadOnlyNotice from '$lib/components/settings/ReadOnlyNotice.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Textarea from '$lib/components/ui/textarea/textarea.svelte';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Switch } from '$lib/components/ui/switch';
  import Spinner from '$lib/components/Spinner.svelte';
  import StepBuilder from '$lib/components/pipelines/StepBuilder.svelte';
  import PipelinePreview from '$lib/components/pipelines/PipelinePreview.svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';

  let token: string | null = null;
  let organizationId = $state<string | null>(null);
  let role = $state<string | null>(null);
  let canEdit = $derived(role === 'owner' || role === 'admin');
  let pipelineProjectId = $state<string | null>(null);
  let initialOrgId: string | null = null;

  let pipelineId = $derived(page.params.id);

  let name = $state('');
  let description = $state('');
  let enabled = $state(true);
  let steps = $state<PipelineStep[]>([]);
  let loadingPipeline = $state(true);
  let saving = $state(false);
  let loadError = $state<string | null>(null);
  let saveError = $state<string | null>(null);
  let failures = $state<Failures | undefined>(undefined);
  let projectName = $state<string | null>(null);
  let projectsFailed = $state(false);

  /** The draft as last loaded or saved. */
  let saved = $state<string | null>(null);
  const draft = () => JSON.stringify([name, description, enabled, steps]);
  let pendingLeave = $state<(() => void) | null>(null);
  guardUnsavedChanges(
    () => canEdit && saved !== null && draft() !== saved,
    (proceed) => (pendingLeave = proceed)
  );

  authStore.subscribe((s) => {
    token = s.token;
  });

  organizationStore.subscribe((s) => {
    organizationId = s.currentOrganization?.id ?? null;
    role = s.currentOrganization?.role ?? null;
  });

  $effect(() => {
    if (!token) {
      goto('/login');
      return;
    }
    if (!organizationId) {
      loadError = 'No organization selected';
      loadingPipeline = false;
      return;
    }
    if (initialOrgId && initialOrgId !== organizationId) {
      goto('/dashboard/settings/pipelines');
      return;
    }
    initialOrgId = organizationId;
    loadPipeline();
  });

  async function loadPipeline() {
    loadingPipeline = true;
    loadError = null;
    try {
      const pipeline = await pipelineStore.get(pipelineId, organizationId!);
      name = pipeline.name;
      description = pipeline.description ?? '';
      enabled = pipeline.enabled;
      steps = pipeline.steps;
      pipelineProjectId = pipeline.projectId;
      failures = pipeline.failures24h;
      saved = draft();
      if (pipeline.projectId) loadProjectName();
    } catch (e) {
      loadError = e instanceof Error ? e.message : 'Could not load pipeline';
    } finally {
      loadingPipeline = false;
    }
  }

  async function loadProjectName() {
    projectsFailed = false;
    try {
      const res = await projectsAPI.getProjects(organizationId!);
      projectName = res.projects.find((p) => p.id === pipelineProjectId)?.name ?? null;
    } catch {
      projectsFailed = true;
    }
  }

  async function handleSave() {
    if (!organizationId) return;
    if (!name.trim()) {
      toastStore.error('Enter a pipeline name');
      return;
    }
    saving = true;
    saveError = null;
    // What is being sent: edits made while it travels stay unsaved.
    const sent = draft();
    try {
      await pipelineStore.update(pipelineId, organizationId, {
        name: name.trim(),
        // Empty text clears it; leaving it out would keep the old one.
        description: description.trim(),
        steps,
        enabled,
      });
      saved = sent;
      toastStore.success('Pipeline saved');
    } catch (e) {
      saveError = e instanceof Error ? e.message : 'Could not save pipeline';
      toastStore.error(saveError);
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head>
  <title>Edit pipeline - LogTide</title>
</svelte:head>

<div class="space-y-6">
  <PageHeader
    title="Edit pipeline"
    appliesTo={pipelineProjectId ? 'project' : 'organization'}
    description="Update pipeline configuration."
    breadcrumbs={[
      { label: 'Pipelines', href: '/dashboard/settings/pipelines' },
      { label: name || 'Edit pipeline' },
    ]}
  >
    {#snippet actions()}
      <Button
        variant="ghost"
        size="icon"
        aria-label="Back to pipelines"
        onclick={() => goto('/dashboard/settings/pipelines')}
      >
        <ArrowLeft class="w-4 h-4" />
      </Button>
    {/snippet}
  </PageHeader>

  {#if !canEdit}
    <ReadOnlyNotice what="log pipelines" />
  {/if}

  <PipelineNotes />

  {#if loadingPipeline}
    <div class="flex items-center justify-center py-16">
      <Spinner size="md" />
      <span class="ml-2 text-sm text-muted-foreground">Loading pipeline...</span>
    </div>
  {:else if loadError}
    <div class="py-4">
      {#if organizationId}
        <LoadError message={loadError} onRetry={loadPipeline} />
      {:else}
        <p class="text-sm text-destructive-text">{loadError}</p>
      {/if}
    </div>
  {:else}
    <div class="space-y-2">
      <p class="text-sm" data-testid="pipeline-scope">
        <span class="text-muted-foreground">Applies to:</span>
        {#if pipelineProjectId}
          Project <span class="font-medium">{projectName ?? ''}</span>
        {:else}
          <span class="font-medium">Organization-wide</span> (projects without their own pipeline)
        {/if}
      </p>
      {#if projectsFailed}
        <LoadError message="Could not load projects." onRetry={loadProjectName} />
      {/if}
      <PipelineFailures {failures} explain />
    </div>

    <!-- Basic Info -->
    <Card>
      <CardHeader>
        <CardTitle>Basic info</CardTitle>
      </CardHeader>
      <CardContent class="space-y-4">
        <div class="space-y-2">
          <Label for="pipeline-name">Name *</Label>
          <Input
            id="pipeline-name"
            type="text"
            placeholder="nginx-access-logs"
            bind:value={name}
            disabled={saving || !canEdit}
          />
        </div>
        <div class="space-y-2">
          <Label for="pipeline-desc">Description</Label>
          <Textarea
            id="pipeline-desc"
            placeholder="Parse nginx access log format and enrich with GeoIP data"
            bind:value={description}
            disabled={saving || !canEdit}
            rows={2}
          />
        </div>
        <div class="flex items-center gap-3">
          <Switch bind:checked={enabled} disabled={saving || !canEdit} aria-label="Enabled" />
          <span class="text-sm">{enabled ? 'Enabled' : 'Disabled'}</span>
        </div>
      </CardContent>
    </Card>

    <!-- Steps -->
    <Card>
      <CardHeader>
        <CardTitle>Pipeline steps</CardTitle>
        <CardDescription>
          Steps are executed in order. Each step can parse or enrich log data.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <StepBuilder {steps} readonly={!canEdit} onChange={(s) => { steps = s; }} />
      </CardContent>
    </Card>

    <!-- Preview -->
    {#if organizationId}
      <PipelinePreview {organizationId} {steps} projectId={pipelineProjectId} />
    {/if}

    {#if saveError}
      <p class="text-right text-sm text-destructive-text" role="alert">{saveError}</p>
    {/if}

    <!-- Actions -->
    {#if canEdit}
      <div class="flex items-center justify-end gap-3">
        <Button
          variant="outline"
          onclick={() => goto('/dashboard/settings/pipelines')}
          disabled={saving}
        >
          Cancel
        </Button>
        <Button {@attach shortcutKey(PAGE_KEYS.save, 'Save')} onclick={handleSave} disabled={saving || !name.trim()}>
          {saving ? 'Saving...' : 'Save changes'}
        </Button>
      </div>
    {/if}
  {/if}
</div>

<UnsavedChangesDialog bind:pending={pendingLeave} />
