<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { authStore } from '$lib/stores/auth';
  import { organizationStore } from '$lib/stores/organization';
  import { toastStore } from '$lib/stores/toast';
  import { pipelineStore } from '$lib/stores/log-pipeline';
  import { logPipelineAPI } from '$lib/api/log-pipeline';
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
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import StepBuilder from '$lib/components/pipelines/StepBuilder.svelte';
  import PipelinePreview from '$lib/components/pipelines/PipelinePreview.svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import Upload from '@lucide/svelte/icons/upload';

  let token: string | null = null;
  let organizationId = $state<string | null>(null);
  let role = $state<string | null>(null);
  let canEdit = $derived(role === 'owner' || role === 'admin');
  let pipelineProjectId = $state<string | null>(null);
  /** The organization of the pipeline. The switcher does not change it. */
  let pageOrgId = $state<string | null>(null);
  let loadedId: string | undefined;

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
    // The role in the organization of the pipeline, not in the one just chosen.
    if (!pageOrgId || organizationId === pageOrgId) role = s.currentOrganization?.role ?? null;
  });

  $effect(() => {
    if (!token) {
      goto('/login');
      return;
    }
    const current = organizationId;
    const id = pipelineId;
    untrack(() => {
      if (!pageOrgId) {
        if (!current) {
          loadError = 'No organization selected';
          loadingPipeline = false;
          return;
        }
        pageOrgId = current;
      } else if (current !== pageOrgId) {
        // Asks first when there are unsaved changes. Staying keeps this organization.
        goto('/dashboard/settings/pipelines');
        return;
      } else if (id === loadedId) {
        // Back on this organization: loading again would drop the draft.
        return;
      }
      loadedId = id;
      loadPipeline();
    });
  });

  async function loadPipeline() {
    loadingPipeline = true;
    loadError = null;
    try {
      const pipeline = await pipelineStore.get(pipelineId, pageOrgId!);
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
      const res = await projectsAPI.getProjects(pageOrgId!);
      projectName = res.projects.find((p) => p.id === pipelineProjectId)?.name ?? null;
    } catch {
      projectsFailed = true;
    }
  }

  let importOpen = $state(false);
  let importText = $state('');
  let importing = $state(false);
  let importError = $state<string | null>(null);

  /** Fills the form from a file. Nothing is written until Save. */
  async function handleImport() {
    if (!pageOrgId || !importText.trim()) return;
    importing = true;
    importError = null;
    try {
      const file = await logPipelineAPI.parseYaml(pageOrgId, importText);
      if (file.name) name = file.name;
      if (file.description !== undefined) description = file.description;
      steps = file.steps;
      importOpen = false;
      importText = '';
      toastStore.success('Loaded into the form. Save to keep it.');
    } catch (e) {
      importError = e instanceof Error ? e.message : 'Could not read the YAML';
    } finally {
      importing = false;
    }
  }

  async function handleSave() {
    if (!pageOrgId) return;
    if (!name.trim()) {
      toastStore.error('Enter a pipeline name');
      return;
    }
    saving = true;
    saveError = null;
    // What is being sent: edits made while it travels stay unsaved.
    const sent = draft();
    try {
      await pipelineStore.update(pipelineId, pageOrgId, {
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
    appliesTo={saved === null ? undefined : pipelineProjectId ? 'project' : 'organization'}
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
      {#if canEdit && !loadingPipeline && !loadError}
        <Button variant="outline" class="gap-2" onclick={() => {
            importError = null;
            importOpen = true;
          }}>
          <Upload class="w-4 h-4" aria-hidden="true" />
          Import YAML
        </Button>
      {/if}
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
      {#if pageOrgId}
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
    {#if pageOrgId}
      <PipelinePreview organizationId={pageOrgId} {steps} projectId={pipelineProjectId} />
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

<Dialog bind:open={importOpen}>
  <DialogContent class="max-w-lg">
    <DialogHeader>
      <DialogTitle>Import YAML</DialogTitle>
      <DialogDescription>
        The steps replace the ones in the form, with the name and description when the file has them. Nothing is stored
        until you save.
      </DialogDescription>
    </DialogHeader>
    <div class="space-y-2">
      <Textarea
        aria-label="Pipeline YAML"
        placeholder="steps:&#10;  - type: parser&#10;    parser: nginx"
        bind:value={importText}
        rows={12}
        class="font-mono text-sm"
        disabled={importing}
      />
      {#if importError}
        <p class="text-sm text-destructive-text" role="alert">{importError}</p>
      {/if}
    </div>
    <DialogFooter>
      <Button variant="outline" onclick={() => (importOpen = false)} disabled={importing}>Cancel</Button>
      <Button onclick={handleImport} disabled={importing || !importText.trim()}>
        {importing ? 'Reading...' : 'Load into form'}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
